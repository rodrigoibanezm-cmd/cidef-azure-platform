import { queryDb } from './db.js';
import {
  ensureVehicleLifecycleColumns as ensure,
  preserveVehicleLifecycleInSnapshot as preserve,
  syncVehiculosFromRvm as sync,
} from '../../../lib/rvm/sync-vehiculos-rvm.js';

export const ensureVehicleLifecycleColumns = (tableName = 'public.vehiculos_raw', execute = queryDb) => ensure(tableName, execute);
export const preserveVehicleLifecycleInSnapshot = (stagingTable, execute = queryDb) => preserve(stagingTable, execute);
export const syncVehiculosFromRvm = (execute = queryDb, options = {}) => sync(execute, options);
