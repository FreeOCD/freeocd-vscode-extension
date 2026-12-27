import * as assert from 'node:assert/strict';
import { loadDapjs } from '../common/dapjs-loader';

suite('DAP.js bundle validation', () => {
  class Constructor {}
  const valid = { CmsisDAP: Constructor, ADI: Constructor, CortexM: Constructor };

  test('accepts the real bundle and valid direct and wrapped exports', () => {
    const real = loadDapjs();
    assert.equal(typeof real.CortexM.prototype.readCoreRegister, 'function');
    assert.equal(loadDapjs(() => valid), valid);
    assert.equal(loadDapjs(() => ({ DAPjs: valid })), valid);
  });

  test('rejects missing bundles and nonconstructable exports without invoking them', () => {
    assert.throws(() => loadDapjs(() => { throw new Error('missing file'); }), { code: 'DAPJS_MISSING' });
    assert.throws(() => loadDapjs(() => null), { code: 'DAPJS_MISSING' });
    const fakePrototype = Object.assign(() => assert.fail('Must not run'), { prototype: {} });
    for (const broken of [undefined, {}, () => {}, fakePrototype, function* () { yield 1; }]) {
      for (const key of Object.keys(valid)) {
        assert.throws(() => loadDapjs(() => ({ ...valid, [key]: broken })), { code: 'DAPJS_MISSING' });
      }
    }
  });
});
