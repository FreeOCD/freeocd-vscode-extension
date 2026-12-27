/**
 * Runtime loader for the DAPjs UMD bundle.
 *
 * Why this exists
 * ---------------
 * The DAPjs UMD bundle (`dap.umd.js`) is copied into `out/` by
 * `CopyWebpackPlugin` at build time. We cannot use a static `import` because:
 *
 *   1. DAPjs ships as UMD, not ESM.
 *   2. webpack resolves `require('./dap.umd.js')` at build time. Because the
 *      file lives in `out/` (not in `src/`), webpack reports
 *      `Module not found` errors during compilation.
 *
 * The fix is to reference the bundle through `__non_webpack_require__`, a
 * webpack 5 built-in that compiles to the original Node.js `require` function
 * in the output bundle. This defers resolution until runtime, when
 * `dap.umd.js` sits next to the compiled `extension.js` / `mcp-server.js` in
 * the `out/` directory.
 */

import { FreeOcdError } from './errors';
import type { DapjsTransport } from '../transport/transport-interface';
import type { CmsisDapProxy, CortexMProcessor, DapAdi } from '../dap/dapjs-types';
// `DapjsTransport` is referenced for `CmsisDAP` construction; `ADI` accepts
// either a raw transport or a `CmsisDAP` proxy — we model that union below.

// Provided by webpack 5 — replaced with the original Node require() at bundle
// time so that we can resolve modules that webpack shouldn't try to inline.
// See https://webpack.js.org/api/module-variables/#__non_webpack_require__-webpack-specific
declare const __non_webpack_require__: NodeRequire | undefined;

export interface DapjsModule {
  CmsisDAP: new (transport: DapjsTransport, mode: number) => CmsisDapProxy;
  /**
   * `ADI` accepts either a raw `DapjsTransport` or a wrapping `CmsisDAP`
   * proxy (the latter is what `ConnectionManager` passes so DP power-up
   * happens on the same proxy that downstream layers share). The DAPjs
   * typings upstream only document the transport form, so we widen the
   * constructor here to reflect real usage and avoid `as never` casts at
   * the call site.
   */
  ADI: new (transportOrProxy: DapjsTransport | CmsisDapProxy) => DapAdi;
  CortexM: new (proxy: CmsisDapProxy) => CortexMProcessor;
  DAPProtocol?: unknown;
}

/**
 * Load the DAPjs UMD bundle that webpack copies to `out/dap.umd.js`.
 *
 * @throws {FreeOcdError} with code `DAPJS_MISSING` if the bundle is absent or
 *   does not expose the expected exports.
 */
export function loadDapjs(loadBundle?: () => unknown): DapjsModule {
  let mod: unknown;
  try {
    mod = loadBundle ? loadBundle() : requireBundle();
  } catch (err) {
    throw new FreeOcdError(
      `DAPjs UMD bundle not found (${(err as Error).message}). ` +
        'Run `npm run build:dapjs` and rebuild the extension.',
      'DAPJS_MISSING'
    );
  }

  const dapjs = ((mod as { DAPjs?: DapjsModule })?.DAPjs ?? mod) as DapjsModule;
  if (
    !dapjs ||
    !isConstructor(dapjs.CmsisDAP) ||
    !isConstructor(dapjs.ADI) ||
    !isConstructor(dapjs.CortexM)
  ) {
    throw new FreeOcdError(
      'DAPjs UMD bundle is malformed (expected CmsisDAP/ADI/CortexM constructors). ' +
        'Rebuild with `npm run build:dapjs`.',
      'DAPJS_MISSING'
    );
  }
  return dapjs;
}

function requireBundle(): unknown {
  const bundled = typeof __non_webpack_require__ === 'function';
  const req = bundled ? __non_webpack_require__ : require;
  return req!(bundled ? './dap.umd.js' : '../dap.umd.js');
}

function isConstructor(value: unknown): boolean {
  if (typeof value !== 'function' || typeof value.prototype !== 'object' || value.prototype === null) {
    return false;
  }
  try {
    Reflect.construct(Object, [], value);
    return true;
  } catch {
    return false;
  }
}
