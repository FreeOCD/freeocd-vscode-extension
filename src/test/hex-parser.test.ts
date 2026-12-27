import * as assert from 'node:assert/strict';
import { parseIntelHex } from '../flasher/hex-parser';

suite('Intel HEX parser', () => {
  const eof = ':00000001FF';

  test('handles blank lines, CRLF, and gaps', () => {
    const parsed = parseIntelHex(['', ':01001000AA45', ' ', ':01001300BB31', eof, ''].join('\r\n'));
    assert.deepEqual([...parsed.data], [0xaa, 0xff, 0xff, 0xbb]);
    assert.equal(parsed.startAddress, 0x10);
  });

  test('handles unsigned extended linear addresses', () => {
    const parsed = parseIntelHex([':0200000480007A', ':01001000AA45', eof].join('\n'));
    assert.equal(parsed.startAddress, 0x80000010);
    assert.deepEqual([...parsed.data], [0xaa]);
  });

  test('handles extended segment addresses', () => {
    const parsed = parseIntelHex([':020000021234B6', ':01001000AA45', eof].join('\n'));
    assert.equal(parsed.startAddress, 0x12350);
  });

  for (const [name, input, expected] of [
    ['empty input', '', /data records/i],
    ['partial hex pair', ':010000000GFF', /invalid hex byte/i],
    ['non-record text', 'firmware\n:01001000AA45', /expected a HEX record/i],
    ['data after EOF', `${eof}\n:01001000AA45`, /after EOF/i],
    ['checksum mismatch', ':01001000AA44', /checksum/i],
    ['out-of-range 32-bit data', ':02000004FFFFFC\n:02FFFF00000000', /32-bit/i],
    ['an unsupported type', `:00000006FA\n:01001000AA45\n${eof}`, /unsupported Intel HEX record type 0x06/i],
    ['a sparse image beyond the span limit', `:01000000AA55\n:0200000480007A\n:01001000AA45\n${eof}`, /exceeding the 67108864-byte limit/i]
  ] as const) {
    test(`rejects ${name}`, () => {
      assert.throws(() => parseIntelHex(input), expected);
    });
  }
});
