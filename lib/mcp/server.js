import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { interactionSchema } from '../p3/interaction.js';
import { registerResearchTool } from './research.js';
import { commercialDateForDay } from '../ventas/commercialMonth.js';
import { describeDataSource, inspectDataSource, fetchDataSource, resolveDataObservation, listDataSources } from '../data-floor/registry.js';
import { discoverP2Units, describeP2Unit } from '../p2/registry.js';
import { executeP2 } from '../p2/execute.js';
import { resolveIdentity, listIdentityDimensions } from '../data-floor/identityResolver.js';
import { DIMENSIONS as SALES_DIMENSIONS } from '../data-floor/sales/contract.js';
import { observeSalesWindows } from '../data-floor/sales/windowObserve.js';
import { observeSalesMany, SALES_BATCH_FILTERS } from '../data-floor/sales/multiObserve.js';
import { shareRunExecution } from '../data-floor/runUniverses.js';
import { withP1SqlLimit } from '../azure-postgres.js';
import { journalP3Tool, getP3Run, resolveP1EvidenceRefs, findCurrentRunSalesFetch } from '../p3/executionJournal.js';

async function traced(run_id,floor,tool_name,input,fn){const started=Date.now();try{const out=await fn();await journalP3Tool({run_id,floor,tool_name,input,output:out,duration_ms:Date.now()-started});return out;}catch(error){await journalP3Tool({run_id,floor,tool_name,input,status:'FAILED',error_code:error?.code||error?.name||'ERROR',output:{error:{code:error?.code||error?.name||'ERROR',message:error?.message??String(error),...(error?.details?{details:error.details}:{})}},duration_ms:Date.now()-started}).catch(()=>{});throw error;}}

function p1JournalInput(args) {
  // P3 already excludes research metadata when matching SALES observation inputs.
  const p1_performance = {sql_wait_ms: 0, execution_ms: 0, reuse: null};
  return {...args, research: {...args.research, p1_performance}};
}

async function measureP1(input, operation, limitSql = true) {
  const timing = input.research.p1_performance;
  const started = performance.now();
  try {
    return await (limitSql ? withP1SqlLimit(operation, timing) : operation());
  } finally {
    // Execution is elapsed time, while SQL queue waits can overlap each other.
    timing.execution_ms = Math.round(performance.now() - started);
    timing.sql_wait_ms = Math.round(timing.sql_wait_ms);
  }
}

function tracedP1(args, tool, operation, limitSql) {
  const input = p1JournalInput(args);
  return traced(args.run_id, 'P1', tool, input, () => measureP1(input, operation, limitSql));
}

async function fetchSalesInRun(args, fetch) {
  const { run_id, source, filters, fields } = args;
  const parameters = { filters, fields };
  const input = p1JournalInput(args);
  const started = Date.now();
  let ownsExecution = false;
  try {
    const original = await shareRunExecution(run_id, source, 'data_fetch', parameters, async () => {
      ownsExecution = true;
      const prior = await findCurrentRunSalesFetch({ run_id, source, ...parameters });
      if (prior) return { ...prior, reused: true };

      const output = await measureP1(input, fetch);
      // Publish the event before releasing concurrent callers.
      const sequence_no = await journalP3Tool({
        run_id, floor: 'P1', tool_name: 'data_fetch', input, output, duration_ms: Date.now() - started,
      });
      return { sequence_no, output_json: output };
    });

    if (!ownsExecution || original.reused) {
      input.reused_from_sequence_no = original.sequence_no;
      input.research.p1_performance.reuse = ownsExecution ? 'evidence' : 'in_flight';
      await journalP3Tool({
        run_id, floor: 'P1', tool_name: 'data_fetch', input, output: original.output_json,
        duration_ms: Date.now() - started,
      });
    }
    return original.output_json;
  } catch (error) {
    const code = error?.code || error?.name || 'ERROR';
    await journalP3Tool({
      run_id, floor: 'P1', tool_name: 'data_fetch', input, status: 'FAILED', error_code: code,
      output: { error: { code, message: error?.message ?? String(error), ...(error?.details ? { details: error.details } : {}) } },
      duration_ms: Date.now() - started,
    }).catch(() => {});
    throw error;
  }
}

const QUERY_ROUTING_CONTRACT = "For simple factual questions use data_query without evidence_shape or P2. Specialized evidence shapes are for explicit analytical requirements. Use data_describe for action-specific parameters; data_resolve only supports its advertised dimensions. For analytical questions verify indispensable external reference evidence before costly history or observations. If a required reference is missing or certification fails, stop that calculation; do not change the requested period or scope to manufacture an answer. Retry only when the error identifies a correctable parameter, using the published contract.";
const COMMERCIAL_RESPONSE_CONTRACT = "For commercial answers use the requested measure and its certified payload, respecting scope, units, status and limitations. Coverage, quality, lineage and source row counts are technical diagnostics, not commercial measures; never present them as sales, operations, units, customers or other business totals, even if labeled recognized or excluded. Do not infer business meaning or causes from diagnostic counts. Mention diagnostics only when explicitly requested or when they materially limit the validity of the requested result; identify them as diagnostics. Never hide partial or failed certification.";

export function createMcpServer({recordP3Interaction = null} = {}){
  const server=new McpServer(
    {name:'cidef',version:'1.6.0'},
    {instructions:(process.env.CIDEF_MCP_TOOL_SURFACE === 'legacy' ? 'Resolve CIDEF business questions using three authority levels. P1 alone certifies factual evidence and P2 alone certifies deterministic transformations. Keep one stable run_id for the complete user question. Use P1 and P2 in whatever sequence the investigation requires. Read data_describe for exact measure ids, fields, filters and supported dimensions; never guess aliases. CRM is NOT available in P1: the legacy CRM data is obsolete. Do not cite it as current Salesforce evidence. Use data_observe for certified counts and dimensional splits, and data_resolve for supported identity dimensions. When one question needs multiple compatible SALES totals/groupings at one explicit cutoff, use sales_observe_many so preparation, recognition and the Certified Fact Set are shared inside that one request. For one isolated certified SALES observation use data_observe. Use data_fetch only for individual records, not for totals or grouped metrics. Do not launch multiple independent SALES historical reconstructions concurrently until their cost and concurrency limits have been measured; prefer sequential calls across different periods or cutoffs. Concurrent reconstruction as a cause of timeouts remains an unverified hypothesis: check P3 timing/instrumentation before attributing causality. Tool choice and concurrency guidance only; never change P1 facts or calculations to address it. Use data_fetch only when individual facts are needed; reuse already returned facts instead of fetching the same universe again with fewer fields. On validation errors use the returned allowed values. P2 is needed for analytical transformations, not for a factual SALES count or network split. For PRICING × SALES use one brand-wide data_observe PRICING, one sales_observe_windows with that original complete evidence_id and explicit cutoff, then p2.pricing_window_sales with pricing and sales evidence slots. The reference includes all models/versions/windows even when its payload is large; do not split by model or use data_fetch. For a question bounded to the requested period use INTERSECTION; use FULL_EPISODE only when explicitly requested. P2 computes VIN/day and same-version previous-window acceleration/deceleration; do not calculate them freely or override the evidence scope. Preserve partial/open-window denominators and coexistence limitations. External material or P3 reasoning does not become P1_CERTIFIED or P2_CERTIFIED. Treat failed or ambiguous observations as evidence about the attempted hypothesis rather than automatic proof that the overall question is impossible; revised factual hypotheses must be certified by P1 before being used as certified evidence. Eligible quantitative P1 observations automatically include a certified temporal fingerprint of the same slice for LLM interpretation; eligibility is determined by the P1 evidence contract, not by a semantic classification of the question. It is context, not P2 input. Before each tool call, if possible fill decision with a short goal, why_this_tool, alternatives considered, and expected outcome. It is a declared explanation for P3 audit, not private reasoning or certified factual evidence. Do not invent evidence or recompute a material analytical transformation that belongs to P2.' : "Use data_query as the single entry for P1 factual questions. The tool description contains the available domain, measure and filter contracts; choose source and measure from that catalog. Send one declarative request with time, filters and group_by. Do not call legacy P1 tools or experimental semantic tools. Do not guess unsupported IDs: report contract errors. P1 certifies facts; use p2_discover, p2_describe and p2_execute only for deterministic analytical transformations requiring more than P1. Keep one run_id per question and reuse evidence_ids within that run. Partial-source evidence does not certify global coverage. CRM is not part of P1. Do not invent facts.") + " " + COMMERCIAL_RESPONSE_CONTRACT + " " + QUERY_ROUTING_CONTRACT + (recordP3Interaction ? " At the end of a commercial question, the client should record the original question and final answer via p3_record_interaction. Send only user-visible text necessary for the audit, no private reasoning, secrets or unnecessary personal data. Use GENERATED if called before actual delivery; never claim delivery solely because a tool call succeeded. Use the same run_id and explicit relevant evidence references. This is a client assertion, not certified analysis." : "")}
  );

  // One public P1 entry. Legacy tools still retain their registered handlers
  // and can be exposed for compatibility without changing business logic.
  const sdkRegisterTool = server.registerTool.bind(server);
  server.registerTool = (name, config, handler) => {
    const { publicTool = false, ...sdkConfig } = config;
    const registered = sdkRegisterTool(name, sdkConfig, handler);
    if (process.env.CIDEF_MCP_TOOL_SURFACE !== 'legacy' && !publicTool) {
      registered.disable();
    }
    return registered;
  };

  const tools = new Map();
  const decisionSchema = z.object({
    goal: z.string().min(1).max(240),
    why_this_tool: z.string().min(1).max(300),
    alternatives: z.string().max(300).optional(),
    expected: z.string().min(1).max(240)
  }).strict().optional();
  const registerTool = (name, config, handler) => {
    const inputSchema = {...config.inputSchema, decision: decisionSchema};
    const wrapped = (args, extra) => {
      if (!args.decision) return handler(args, extra);
      const {decision, ...rest} = args;
      return handler({...rest, research: {...rest.research, tool_decision: decision}}, extra);
    };
    tools.set(name, { input: z.object(inputSchema), output: config.outputSchema ? z.object(config.outputSchema) : null, handler: wrapped });
    return server.registerTool(name, {...config, inputSchema}, wrapped);
  };

  registerTool('data_describe',{
    title:'Describe a certified CIDEF factual source',
    description:'Piso 1 discovery. Returns the semantic contract for a factual source without exposing physical tables or SQL. Use its exact measure ids, fields, filters, dimensions and semantic constraints to construct subsequent calls.',
    inputSchema:{run_id:z.string().min(1),source:z.enum(listDataSources())},
    outputSchema:{source:z.string(),version:z.string(),meaning:z.string(),grain:z.string(),date_semantics:z.object({}).catchall(z.any()),measures:z.union([z.object({}).catchall(z.any()),z.array(z.object({}).catchall(z.any()))]).optional(),dimensions:z.array(z.string()).optional(),semantic_constraints:z.array(z.string()).optional(),filters:z.array(z.string()),observation_filters:z.array(z.string()).optional(),fields:z.array(z.string()),operations:z.array(z.string()),evidence_shapes:z.array(z.string()).optional(),evidence_requests:z.object({}).catchall(z.any()).optional(),boolean_logic:z.string(),lineage:z.object({}).catchall(z.any())},
    annotations:{readOnlyHint:true,openWorldHint:false,destructiveHint:false}
  },async(args)=>{const out=await tracedP1(args,'data_describe',()=>describeDataSource(args.source),false);return {structuredContent:out,content:[{type:'text',text:JSON.stringify(out)}]};});

  registerTool('data_inspect',{
    title:'Inspect a certified CIDEF factual universe',
    description:'Piso 1 planning. Applies semantic filters and returns N, shape, coverage and quality without returning the factual rows.',
    inputSchema:{run_id:z.string().min(1),source:z.enum(listDataSources()),filters:z.object({}).catchall(z.any()).default({})},
    outputSchema:{source:z.string(),operation:z.string(),filters:z.object({}).catchall(z.any()),size:z.object({}).catchall(z.any()),shape:z.object({}).catchall(z.any()),quality:z.object({}).catchall(z.any()),lineage:z.object({}).catchall(z.any())},
    annotations:{readOnlyHint:true,openWorldHint:false,destructiveHint:false}
  },async(args)=>{const out=await tracedP1(args,'data_inspect',()=>inspectDataSource(args.source,{filters:args.filters}));return {structuredContent:out,content:[{type:'text',text:JSON.stringify(out)}]};});

  registerTool('data_fetch',{
    title:'Fetch a certified CIDEF factual dataset',
    description:'Piso 1 factual access. Returns a certified WORK dataset. AND is applied between filters; arrays are OR values within a filter.',
    inputSchema:{run_id:z.string().min(1),source:z.enum(listDataSources()),filters:z.object({}).catchall(z.any()).default({}),fields:z.array(z.string()).optional()},
    outputSchema:{source:z.string(),operation:z.string(),dataset:z.string(),version:z.string(),filters:z.object({}).catchall(z.any()),grain:z.string(),size:z.object({}).catchall(z.any()),rows:z.array(z.object({}).catchall(z.any())),quality:z.object({}).catchall(z.any()),lineage:z.object({}).catchall(z.any())},
    annotations:{readOnlyHint:true,openWorldHint:false,destructiveHint:false}
  }, async (args) => {
    const fetch = () => fetchDataSource(args.source, { filters: args.filters, fields: args.fields });
    const out = args.source === 'SALES'
      ? await fetchSalesInRun(args, fetch)
      : await tracedP1(args, 'data_fetch', fetch);
    return { structuredContent: out, content: [{ type: 'text', text: JSON.stringify(out) }] };
  });

  registerTool('data_resolve',{
    title:'Resolve a canonical CIDEF identity',
    description:'Piso 1 identity resolution. Resolves a value against a certified canonical dimension. The model supplies the dimension; the backend performs deterministic identity matching and returns RESOLVED, AMBIGUOUS, or NOT_FOUND.',
    inputSchema:{run_id:z.string().min(1),dimension:z.enum(listIdentityDimensions()),value:z.string().min(1)},
    outputSchema:{dimension:z.string(),input_value:z.string(),identity_contract:z.string(),identity_version:z.string(),status:z.string(),canonical_id:z.string().optional(),canonical_label:z.string().optional(),matches:z.array(z.object({}).catchall(z.any())),lineage:z.object({}).catchall(z.any())},
    annotations:{readOnlyHint:true,openWorldHint:false,destructiveHint:false}
  },async(args)=>{const out=await tracedP1(args,'data_resolve',()=>resolveIdentity(args),false);return {structuredContent:out,content:[{type:'text',text:JSON.stringify(out)}]};});

  registerTool('data_observe',{
    title:'Observe a certified CIDEF factual measure',
    description:'Piso 1 factual observation. Supply source and either a declarative request or the traditional observation fields. The source resolves the declarative request and returns its certified evidence directly. For traditional observations, PRICING returns published commercial-condition windows with COMMERCIAL_CONDITION_WINDOWS; other sources support quantitative observations as described by their contracts. Eligible observations also include a certified temporal fingerprint for the same slice, covering the prior 24 months. This context is delivered directly to the LLM and is not part of P2 evidence inputs.',
    inputSchema:{
      run_id:z.string().min(1),
      source:z.enum(listDataSources()),
      request:z.object({
        measure:z.string().min(1).describe('Exact measure id from data_describe, optionally qualified with the source.'),
        evidence_shape:z.string().min(1).optional().describe('Optional exact evidence shape from data_describe.evidence_requests. Select the shape required by a P2 evidence slot; omit for ordinary observations.'),
        time:z.object({
          period:z.string().optional(), cutoff:z.string().optional(),
          from_period:z.string().optional(), to_period:z.string().optional(),
          bucket:z.string().optional(), snapshot_date:z.string().optional(),
        }).strict().optional().describe('Period, range or snapshot according to the source contract.'),
        filters:z.object({}).catchall(z.any()).optional(),
        group_by:z.array(z.string().min(1)).optional(),
      }).strict().optional(),
      measure:z.string().min(1).describe('Required for traditional observations. Exact measure id from data_describe; SALES uses VIN_SALES. PRICING uses PRICE_EPISODES with evidence_shape=COMMERCIAL_CONDITION_WINDOWS.').optional(),
      evidence_shape:z.enum(['QUANTITATIVE_OBSERVATION','CUMULATIVE_PERIOD_OBSERVATION','PERIOD_CALENDAR','HISTORICAL_PERIOD_SERIES','PERIOD_OBSERVATION_SERIES','DIMENSIONAL_QUANTITATIVE_DATASET','REFERENCE_OBSERVATION','SELLER_CONTRIBUTION_HISTORY','OPERATION_STATE_SNAPSHOT','COMMERCIAL_CONDITION_WINDOWS']).optional().describe('Traditional evidence shape. Defaults to QUANTITATIVE_OBSERVATION.'),
      period:z.string().optional().describe('Period identity YYYY-MM when the requested evidence shape is period-based.'),
      cutoff:z.string().optional().describe('Optional explicit cutoff YYYY-MM-DD. For FORUM OPERATION_STATES + OPERATION_STATE_SNAPSHOT this is the exact snapshot_date and is required. Otherwise, when omitted for an open period, P1 must resolve the latest certified available SALES cutoff; never inherit a cutoff from a previous question or run.'),
      period_from:z.string().optional().describe('First period YYYY-MM for a certified period observation series.'),
      period_to:z.string().optional().describe('Last period YYYY-MM for a certified period observation series.'),
      dimension:z.string().optional().describe('Dimension for DIMENSIONAL_QUANTITATIVE_DATASET evidence. SALES supports '+Object.keys(SALES_DIMENSIONS).join(', ')+'; use NETWORK with brand_id/model_id filters for network splits by brand/model. NETWORK is not a field or filter. RVM supports REGION, BRAND, MODEL, SEGMENT, BRAND_MODEL, SEGMENT_BRAND, SEGMENT_BRAND_MODEL; these use raw source label identities as described by data_describe(RVM). FORUM supports COMMERCIAL_OUTCOME, NETWORK, STORE, SELLER, EXECUTIVE, DISTRIBUTOR, MODEL, VERSION, STATUS, CERTIFIED_STAGE. PRICING supports BRAND, MODEL, VERSION, MODEL_VERSION for commercial-condition windows; every window retains model and version identity.'),
      filters:z.object({}).catchall(z.any()).optional()
    },
    outputSchema:{evidence_id:z.string(),evidence_contract:z.string(),evidence_version:z.string(),authority:z.string(),status:z.string(),source:z.string(),operation:z.string(),grain:z.string(),measure:z.object({}).catchall(z.any()),universe:z.object({}).catchall(z.any()),dimensions:z.object({}).catchall(z.any()),temporal:z.object({}).catchall(z.any()),coverage:z.object({}).catchall(z.any()),payload:z.object({}).catchall(z.any()),lineage:z.object({}).catchall(z.any()),temporal_fingerprint:z.object({}).catchall(z.any()).optional()},
    annotations:{readOnlyHint:true,openWorldHint:false,destructiveHint:false}
  },async(args)=>{
    const {request, run_id, source, research, ...traditional} = args;
    if (request !== undefined && Object.values(traditional).some(value => value !== undefined)) {
      throw new Error('DATA_OBSERVE_MIXED_INPUT: use request or traditional observation fields');
    }
    if (request === undefined && traditional.measure === undefined) throw new Error('DATA_OBSERVE_MEASURE_REQUIRED');
    const observationInput = request === undefined ? {
      ...traditional,
      evidence_shape:traditional.evidence_shape ?? 'QUANTITATIVE_OBSERVATION',
      filters:traditional.filters ?? {},
    } : {request};
    const journalInput=p1JournalInput({run_id, source, ...observationInput, research});
    const out=await traced(run_id,'P1','data_observe',journalInput,()=>resolveDataObservation(run_id,source,observationInput,{
      measureExecution:operation=>measureP1(journalInput,operation),
      onReuse(reuse,sequenceNo){
        if(sequenceNo!==undefined)journalInput.reused_from_sequence_no=sequenceNo;
        journalInput.research.p1_performance.reuse=reuse;
      }
    }));
    return {structuredContent:out,content:[{type:'text',text:JSON.stringify(out)}]};
  });

  const salesFilterValue=z.union([z.string(),z.number()]);
  const salesBatchFilters=z.object(Object.fromEntries(SALES_BATCH_FILTERS.map(key=>[
    key,z.union([salesFilterValue,z.array(salesFilterValue).min(1)]).optional()
  ]))).strict();
  registerTool('sales_observe_many',{
    title:'Observe several compatible SALES measures from one Certified Fact Set',
    description:'Piso 1 SALES only. Executes compatible VIN_SALES operations on one Certified Fact Set at a shared explicit period, cutoff and commercial universe. Use kind=OBSERVE for filters and group_by from the existing SALES dimensions, or omit group_by for a total. Filters use AND across keys and OR within arrays. Example: filters={model_id:[101,102]}, group_by=["MODEL"]. Presets TOTAL, STORE, STORE_FINANCIAL_ENTITY, BRAND_NETWORK and MODEL_NETWORK_BY_BRAND are also supported. FINANCIAL_ENTITY preserves the recognized sale\'s source entity; exact FORUM is UFI executed, other resolved entities are Otros créditos, and unresolved entities are reported separately.',
    inputSchema:{
      run_id:z.string().min(1),
      period:z.string().regex(/^\d{4}-\d{2}$/),
      cutoff:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      commercial_universe:z.enum(['COMPANY','OWN_STORES','DEALERS']).optional().default('COMPANY'),
      operations:z.array(z.union([
        z.object({
          kind:z.enum(['TOTAL','STORE','STORE_FINANCIAL_ENTITY','BRAND_NETWORK','MODEL_NETWORK_BY_BRAND']),
          brand_id:salesFilterValue.optional()
        }),
        z.object({
          kind:z.literal('OBSERVE'),filters:salesBatchFilters.optional(),
          group_by:z.array(z.enum(Object.keys(SALES_DIMENSIONS))).optional()
        }).strict()
      ])).min(1)
    },
    outputSchema:{
      source:z.literal('SALES'),period:z.string(),cutoff:z.string(),commercial_universe:z.string(),
      results:z.array(z.object({operation:z.object({}).catchall(z.any()),evidence:z.object({}).catchall(z.any())})),
      execution:z.object({preparations:z.number(),recognitions:z.number(),enrichments:z.number(),fact_sets:z.number(),selections:z.number(),operations:z.number(),fact_set_fingerprint:z.string()})
    },
    annotations:{readOnlyHint:true,openWorldHint:false,destructiveHint:false}
  },async(args)=>{
    const started=Date.now();
    const journalInput=p1JournalInput(args);
    try{
      const out=await measureP1(journalInput,()=>observeSalesMany(args));
      if(out.execution.preparations===0){
        journalInput.research.p1_performance.reuse=out.execution.fact_sets===0?'fact_set':'preparation';
      }
      await journalP3Tool({
        run_id:args.run_id,
        floor:'P1',
        tool_name:'sales_observe_many',
        input:journalInput,
        output:{
          execution:out.execution,
          results:out.results.map(item=>({operation:item.operation,evidence_id:item.evidence.evidence_id}))
        },
        duration_ms:Date.now()-started
      });
      for(const item of out.results){
        const op=item.operation;
        const group_by=op.group_by??(op.kind==='STORE'?['STORE']:op.kind==='STORE_FINANCIAL_ENTITY'?['STORE','FINANCIAL_ENTITY']:op.kind==='BRAND_NETWORK'?['BRAND','NETWORK']:op.kind==='MODEL_NETWORK_BY_BRAND'?['MODEL','NETWORK']:[]);
        const operationFilters=op.filters??(op.kind==='MODEL_NETWORK_BY_BRAND'?{brand_id:op.brand_id}:{});
        const filters={commercial_universe:out.commercial_universe,date_from:commercialDateForDay(args.period,1),date_to:out.cutoff,...operationFilters};
        await journalP3Tool({run_id:args.run_id,floor:'P1',tool_name:'data_observe',input:{run_id:args.run_id,source:'SALES',measure:'VIN_SALES',period:args.period,cutoff:args.cutoff,group_by,filters,research:args.research},output:item.evidence,duration_ms:null});
      }
      return {structuredContent:out,content:[{type:'text',text:JSON.stringify(out)}]};
    }catch(error){
      await journalP3Tool({run_id:args.run_id,floor:'P1',tool_name:'sales_observe_many',input:journalInput,status:'FAILED',error_code:error?.code||error?.name||'ERROR',output:{error:{code:error?.code||error?.name||'ERROR',message:error?.message??String(error)}},duration_ms:Date.now()-started}).catch(()=>{});
      throw error;
    }
  });


  registerTool('sales_observe_windows',{
    title:'Observe certified SALES across PRICING windows',
    description:'P1 SALES observations using a complete same-run PRICING evidence_id. Pass the original brand-wide evidence once: every model/version/window is processed without copying the payload or model loops. No data_fetch is needed. Loads SALES once; existing LAST recognition is reused per distinct observed end, before version/date selection. INTERSECTION is the default for questions bounded to the requested period: VIN and days use the PRICING intersection only. Explicit FULL_EPISODE preserves full closed windows. Explicit cutoff bounds open/future windows. Partial/open episodes have a bounded observation, never an invented episode end. Then execute p2.pricing_window_sales with pricing and sales evidence ids for certified VIN/day and deterministic previous-window acceleration/deceleration. Its scope must match the SALES evidence. Temporal overlap does not attribute sales to a commercial condition.',
    inputSchema:{run_id:z.string().min(1),pricing_evidence_id:z.string().min(1),cutoff:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      metrics_scope:z.enum(['FULL_EPISODE','INTERSECTION']).default('INTERSECTION'),
      commercial_universe:z.enum(['COMPANY','OWN_STORES','DEALERS']).default('COMPANY')},
    outputSchema:{evidence_id:z.string(),evidence_contract:z.string(),evidence_version:z.string(),
      authority:z.literal('P1_CERTIFIED'),source:z.literal('SALES'),status:z.string(),operation:z.string(),
      measure:z.object({}).catchall(z.any()),universe:z.object({}).catchall(z.any()),temporal:z.object({}).catchall(z.any()),
      payload:z.object({}).catchall(z.any()),execution:z.object({}).catchall(z.any()),lineage:z.object({}).catchall(z.any())},
    annotations:{readOnlyHint:true,openWorldHint:false,destructiveHint:false}
  },async(args)=>{
    const journalInput=p1JournalInput(args);
    const out=await traced(args.run_id,'P1','sales_observe_windows',journalInput,async()=>{
      const {pricing}=await resolveP1EvidenceRefs(args.run_id,{pricing:args.pricing_evidence_id});
      return measureP1(journalInput,()=>observeSalesWindows({...args,pricing}));
    });
    // Existing evidence-reference resolver reads individually journaled data_observe events.
    await Promise.all(out.payload.windows.filter(w=>w.evidence).map(w=>journalP3Tool({run_id:args.run_id,floor:'P1',
      tool_name:'data_observe',input:{source:'SALES',measure:'VIN_SALES',filters:w.evidence.lineage.source_filters,research:args.research},output:w.evidence})));
    await journalP3Tool({run_id:args.run_id,floor:'P1',tool_name:'data_observe',input:args,output:out});
    return {structuredContent:out,content:[{type:'text',text:JSON.stringify(out)}]};
  });

  // The public action catalog is derived from existing private P1 handlers.
  // Ordinary questions always use data_observe; detail/identity and specialized
  // operations remain reachable without exposing extra MCP tools.
  const internalP1Actions = [...tools.keys()];
  const publicCatalog = listDataSources().map(source => {
    const contract = describeDataSource(source);
    const measures = Array.isArray(contract.measures)
      ? contract.measures.map(item => item.id) : Object.keys(contract.measures ?? {});
    return source + ' — measures: ' + measures.join(', ') +
      '; observation filters: ' + (contract.observation_filters??contract.filters).join(', ') + '; evidence_shapes: ' + (contract.evidence_shapes ?? []).join(', ') +
      (contract.dimensions?.length ? '; group_by: ' + contract.dimensions.join(', ') : '');
  }).join('\\n');
  const observation = tools.get('data_observe');
  registerTool('data_query',{
    publicTool:true,
    title:'Query certified CIDEF data',
    description:'One public factual entry. For counts and groupings, omit action and supply source + request (measure, time, filters, group_by): the backend uses certified P1 SQL routing. For a P2 slot, first call action=data_describe for the source, then supply request.evidence_shape and the fields advertised in evidence_requests. A requested shape is never silently substituted. For lists of reference records use data_fetch with arguments.filters; TARGETS reference evidence requires one store_id, while a monthly total omits store_id. For record details or identity use action=data_fetch or data_resolve, with required fields in arguments. Existing specialized P1 actions are accessible through the same entry when explicitly needed, without exposing more tools. Never use FETCH for totals. ' + COMMERCIAL_RESPONSE_CONTRACT + ' ' + QUERY_ROUTING_CONTRACT + ' Supported actions: ' +
      internalP1Actions.join(', ') + '. Available contracts:\\n' + publicCatalog,
    inputSchema:{
      run_id:observation.input.shape.run_id,
      source:observation.input.shape.source.optional(),
      request:observation.input.shape.request,
      action:z.enum(internalP1Actions).default('data_observe'),
      arguments:z.object({}).catchall(z.any()).optional(),
    },
    annotations:{readOnlyHint:true,openWorldHint:false,destructiveHint:false}
  },async({run_id,source,request,action,arguments:parameters={},research},extra)=>{
    if(action==='data_observe' && request===undefined)throw new Error('DATA_QUERY_DECLARATIVE_REQUEST_REQUIRED');
    const backend=tools.get(action);
    const payload={...parameters,run_id,...(source===undefined?{}:{source}),
      ...(request===undefined?{}:{request})};
    try {
      const validated=await backend.input.parseAsync(payload);
      return await backend.handler({...validated,...(research?{research}:{})},extra);
    } catch(error) {
      // Preserve SDK behavior for unknown/internal failures; expose actionable source errors.
      if(!error?.details?.next_action && !(error instanceof z.ZodError))throw error;
      const result={error:{code:error.code??'INVALID_REQUEST',message:error.message,
        ...(error.details??{next_action:'CORRECT_REQUEST',issues:error.issues})}};
      return {isError:true,structuredContent:result,content:[{type:'text',text:JSON.stringify(result)}]};
    }
  });

  registerTool('p2_discover',{
    publicTool:true,
    title:'Discover certified CIDEF analytical transformations',
    description:'Piso 2 discovery. Returns the active semantic pool of certified analytical transformations. It does not rank, route, interpret the user question, or recommend a next action.',
    inputSchema:{run_id:z.string().min(1)},
    outputSchema:{protocol:z.string(),units:z.array(z.object({}).catchall(z.any()))},
    annotations:{readOnlyHint:true,openWorldHint:false,destructiveHint:false}
  },async(args)=>{const out=await traced(args.run_id,'P2','p2_discover',args,()=>discoverP2Units());return {structuredContent:out,content:[{type:'text',text:JSON.stringify(out)}]};});

  registerTool('p2_describe',{
    publicTool:true,
    title:'Describe one certified CIDEF analytical transformation',
    description:'Returns the public semantic and deterministic contract for a P2 unit. It does not evaluate relevance to the current question.',
    inputSchema:{run_id:z.string().min(1),unit_id:z.string().min(1),contract_version:z.string().optional()},
    outputSchema:{unit_id:z.string(),contract_version:z.string(),status:z.string(),semantic_contract:z.object({}).catchall(z.any()),deterministic_contract:z.object({}).catchall(z.any()),executor:z.object({}).catchall(z.any())},
    annotations:{readOnlyHint:true,openWorldHint:false,destructiveHint:false}
  },async(args)=>{const out=await traced(args.run_id,'P2','p2_describe',args,()=>describeP2Unit(args.unit_id,args.contract_version??null));return {structuredContent:out,content:[{type:'text',text:JSON.stringify(out)}]};});

  registerTool('p2_execute',{
    publicTool:true,
    title:'Execute one certified CIDEF analytical transformation',
    description:'Executes a P2 unit selected by the model against P1-certified evidence references produced by P1 within the same run. Pass each evidence slot as its evidence_id; the backend resolves the original certified P1 object, validates it, and never requires the model to copy evidence payloads.',
    inputSchema:{run_id:z.string().min(1),unit_id:z.string().min(1),contract_version:z.string().optional(),evidence:z.object({}).catchall(z.string().min(1).describe('P1 evidence_id produced by data_observe in this same run')),parameters:z.object({}).catchall(z.any()).default({})},
    outputSchema:{status:z.string(),result:z.object({}).catchall(z.any()).optional(),limitations:z.array(z.string()).optional(),lineage:z.object({}).catchall(z.any()).optional(),error:z.object({}).catchall(z.any()).optional()},
    annotations:{readOnlyHint:true,openWorldHint:false,destructiveHint:false}
  },async(args)=>{const out=await traced(args.run_id,'P2','p2_execute',args,async()=>{const resolvedEvidence=await resolveP1EvidenceRefs(args.run_id,args.evidence);return executeP2({...args,evidence:resolvedEvidence});});return {structuredContent:out,content:[{type:'text',text:JSON.stringify(out)}]};});


  registerTool('run_trace',{
    publicTool:true,
    title:'Read one P1/P2/P3 run trace',
    description:'Returns one run and its ordered P1/P2 tool events. Historical child runs remain readable for backward-compatible auditing.',
    inputSchema:{run_id:z.string().min(1)},
    outputSchema:{run:z.object({}).catchall(z.any()).nullable(),children:z.array(z.object({}).catchall(z.any())).optional(),events:z.array(z.object({}).catchall(z.any())).optional()},
    annotations:{readOnlyHint:true,openWorldHint:false,destructiveHint:false}
  },async(args)=>{const out=await getP3Run(args.run_id);const result=out??{run:null,events:[]};return {structuredContent:result,content:[{type:'text',text:JSON.stringify(result)}]};});

  // Not in public data_query action catalog or research coordinator. The
  // transport passes this callback only when the server has a valid private
  // encryption key. Ingestion is open, transcript reading is not.
  if (recordP3Interaction) server.registerTool('p3_record_interaction',{
    publicTool:true,
    title:'Record a commercial question and final answer in P3',
    description:'Append-only audit for the existing commercial run. Anonymous client declaration only; one record per run. Store original user-visible question and final answer, family and same-run P1/P2 references. Do not send hidden reasoning, credentials or unnecessary personal data. GENERATED means composed before delivery; DELIVERED only if client has observed delivery. Use a stable UUID interaction_id for idempotent retry. Answer text is a client assertion, not P1 or P2-certified. No data is returned except a receipt.',
    inputSchema:interactionSchema.innerType().shape,
    annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false}
  },async(args)=>{
    try{
      const out=await recordP3Interaction(args);
      return {structuredContent:out,content:[{type:'text',text:JSON.stringify(out)}]};
    }catch(error){
      const code=['INVALID_INTERACTION','INTERACTION_REFERENCE_NOT_FOUND','INTERACTION_ID_CONFLICT','INTERACTION_RUN_ALREADY_RECORDED','RUN_IDENTITY_VIOLATION','INTERACTION_DISABLED'].includes(error?.code)?error.code:'INTERACTION_JOURNAL_UNAVAILABLE';
      const out={error:code};
      return {isError:true,structuredContent:out,content:[{type:'text',text:JSON.stringify(out)}]};
    }
  });
  registerResearchTool(server, tools);
  return server;
}
