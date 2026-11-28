import { AsyncLocalStorage } from 'node:async_hooks';
import { BlobServiceClient } from '@azure/storage-blob';

const context = new AsyncLocalStorage();
export const SOURCE_PREFIXES = [
  'ventas/Base_Unidades_por_Vistas_',
  'ventas/Estadisticas_de_Venta_por_Vista_',
  'ventas/Listado_Notas_de_Venta_',
  'ventas/NC_DFM_',
];

export function validDate(date) {
  return typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)
    && Number.isFinite(Date.parse(date + 'T00:00:00Z'))
    && new Date(date + 'T00:00:00Z').toISOString().slice(0, 10) === date;
}

export function sourceContext() {
  const value = context.getStore();
  if (!value) throw new Error('SALES source context is required');
  return value;
}
export function withSourceContext(value, callback) { return context.run(value, callback); }

export function createContainer() {
  const connection = process.env.AZURE_STORAGE_CONNECTION_STRING;
  if (!connection) throw new Error('AZURE_STORAGE_CONNECTION_STRING is required');
  const service = BlobServiceClient.fromConnectionString(connection);
  if (!service.url.startsWith('https://') || !new URL(service.url).hostname.endsWith('.blob.core.windows.net')) {
    throw new Error('An HTTPS Azure Blob Storage endpoint is required');
  }
  return service.getContainerClient(process.env.AZURE_CONTAINER || 'cidef');
}

export async function inspectDay(container, date) {
  if (!validDate(date)) throw new Error('Source date must be valid YYYY-MM-DD');
  const files = [];
  for (const prefix of SOURCE_PREFIXES) {
    const key = prefix + date.replaceAll('-', '_') + '.xlsx';
    const properties = await container.getBlobClient(key).getProperties();
    if (!properties.etag || !properties.contentLength) throw new Error('Empty/unversioned SALES source: ' + key);
    files.push({ Key: key, ETag: properties.etag, LastModified: properties.lastModified,
      size: properties.contentLength, prefix });
  }
  return files;
}

export async function findDailyXlsx(prefix) {
  const file = sourceContext().files.find(item => item.prefix === prefix);
  if (!file) throw new Error('Missing preflighted daily SALES source: ' + prefix);
  return file;
}

export async function downloadBlobObject(key) {
  const { container, files } = sourceContext();
  const file = files.find(item => item.Key === key);
  if (!file) throw new Error('Source outside requested SALES batch');
  return container.getBlobClient(key).downloadToBuffer(undefined, undefined, {
    conditions: { ifMatch: file.ETag },
  });
}

export function blobSource(file) {
  return { provider: 'azure-blob', container: sourceContext().container.containerName,
    key: file.Key, etag: file.ETag, lastModified: file.LastModified, size: file.size };
}

// Select the highest complete numbered pair, never fall back to daily files.
export async function inspectIntraday(container,date) {
  if(!validDate(date))throw Error('Source date must be valid YYYY-MM-DD');
  const day=date.replaceAll('-','_'), prefixes=SOURCE_PREFIXES.slice(1,3), sets=[];
  for(const prefix of prefixes){
    const base=prefix+day+'_', numbers=new Set();
    for await(const blob of container.listBlobsFlat({prefix:base})){
      const match=blob.name.slice(base.length).match(/^([1-9][0-9]*)\\.xlsx$/);
      if(match&&Number.isSafeInteger(Number(match[1])))numbers.add(Number(match[1]));
    }
    sets.push(numbers);
  }
  const sequence=Math.max(0,...[...sets[0]].filter(n=>sets[1].has(n)));
  if(!sequence)throw Error('No complete intraday SALES pair for '+date);
  const files=[];
  for(const prefix of prefixes){
    const Key=prefix+day+'_'+sequence+'.xlsx',p=await container.getBlobClient(Key).getProperties();
    if(!p.etag||!p.contentLength)throw Error('Empty/unversioned intraday source: '+Key);
    files.push({Key,ETag:p.etag,LastModified:p.lastModified,size:p.contentLength,prefix});
  }
  return {files,sequence};
}
