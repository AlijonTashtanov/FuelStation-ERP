/**
 * Import-time shim: unwrap the DPAPI-protected secrets into process.env BEFORE
 * anything else loads. This MUST be the first app import in main.ts (right after
 * reflect-metadata): `ConfigModule.forRoot`'s validateEnv executes at app.module
 * IMPORT time (decorator evaluation), not inside bootstrap() — so a call placed
 * in the bootstrap body runs too late, and a stripped `.env`
 * (EDGE_PROTECT_SECRET=on) fails the now-fatal CONFIG_ENC_KEY/JWT checks before
 * the secrets were ever unwrapped. That exact ordering crash-looped a station
 * after the 1.0.13 OTA (validate died at import; the unwrap never ran).
 */
import { resolveEdgeConfigSecret } from './edge-secret-store';

resolveEdgeConfigSecret();
