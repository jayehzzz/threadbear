// Limiting a Fly key to one app (src/fly-key.ts), against keys Fly's own
// library (github.com/superfly/macaroon) made, before and after it added the
// same limit. Its signing key is 32 zero bytes, so they open nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { onlyForApp } from '../../src/fly-key.ts';

const made: [number, string, string][] = [
  [7, 'fm2_lJPEA2tpZMQQX9JNKRoM+fPLFR6/lrn1aMK1aHR0cHM6Ly9hcGkuZmx5LmlvL3YxkMQgoEBfLSfp6adOx8TDvasJVTrvrbVfLNez07ycDUdLy4I=', 'fm2_lJPEA2tpZMQQX9JNKRoM+fPLFR6/lrn1aMK1aHR0cHM6Ly9hcGkuZmx5LmlvL3YxkgORgQcfxCC3v+f7MVK/5lK/EeuwCgJrWcoajsmXwQao0s17Ao867Q=='],
  [7, 'fm2_lJPEA2tpZMQQt7CrRZYyOGF476X+Ns7Q5MK1aHR0cHM6Ly9hcGkuZmx5LmlvL3Yx3AAeAJLNA+gfAJLNA+kfAJLNA+ofAJLNA+sfAJLNA+wfAJLNA+0fAJLNA+4fAJLNA+8fAJLNA/AfAJLNA/EfAJLNA/IfAJLNA/MfAJLNA/QfAJLNA/UfAJLNA/YfxCBQz1Oad+XJLqZjVsZzmJVuUgxa+1D+Lk+18naqn/9/ng==', 'fm2_lJPEA2tpZMQQt7CrRZYyOGF476X+Ns7Q5MK1aHR0cHM6Ly9hcGkuZmx5LmlvL3Yx3AAgAJLNA+gfAJLNA+kfAJLNA+ofAJLNA+sfAJLNA+wfAJLNA+0fAJLNA+4fAJLNA+8fAJLNA/AfAJLNA/EfAJLNA/IfAJLNA/MfAJLNA/QfAJLNA/UfAJLNA/YfA5GBBx/EIKnfJH7QBm3cmcrxsPoCG3OfCCpUSN/lIUM8+MrMYpvz'],
  [200, 'fm2_lJPEA2tpZMQQ8B56IU64f2RbNABJQmS2wcK1aHR0cHM6Ly9hcGkuZmx5LmlvL3YxkMQgxp+yR3M1ZXfWS+Erq5CGpxgnDEp3UmcWJjAShVAQcL4=', 'fm2_lJPEA2tpZMQQ8B56IU64f2RbNABJQmS2wcK1aHR0cHM6Ly9hcGkuZmx5LmlvL3YxkgORgczIH8Qg88P7BnOfpOG1xsznAzZp/7tewWlAv/c03mbZ1y/7YJM='],
  [200, 'fm2_lJPEA2tpZMQQBuec3g4agfYhgefJxALBOcK1aHR0cHM6Ly9hcGkuZmx5LmlvL3Yx3AAeAJLNA+gfAJLNA+kfAJLNA+ofAJLNA+sfAJLNA+wfAJLNA+0fAJLNA+4fAJLNA+8fAJLNA/AfAJLNA/EfAJLNA/IfAJLNA/MfAJLNA/QfAJLNA/UfAJLNA/YfxCCDXRWrzjWuVXv6a6q9/FzMeMG0kdUfI9k7NxbLNK+Law==', 'fm2_lJPEA2tpZMQQBuec3g4agfYhgefJxALBOcK1aHR0cHM6Ly9hcGkuZmx5LmlvL3Yx3AAgAJLNA+gfAJLNA+kfAJLNA+ofAJLNA+sfAJLNA+wfAJLNA+0fAJLNA+4fAJLNA+8fAJLNA/AfAJLNA/EfAJLNA/IfAJLNA/MfAJLNA/QfAJLNA/UfAJLNA/YfA5GBzMgfxCDwvIIm0euLVva4Z/1jsjky5XalrmXOZxB0Sewqkdkv6g=='],
  [40000, 'fm2_lJPEA2tpZMQQU+9Dz4zmXdnXPcH4hy7M5sK1aHR0cHM6Ly9hcGkuZmx5LmlvL3YxkMQgZMPw2HJszvEEaokr1PrINPwwmp+ws05seBSNhthk78o=', 'fm2_lJPEA2tpZMQQU+9Dz4zmXdnXPcH4hy7M5sK1aHR0cHM6Ly9hcGkuZmx5LmlvL3YxkgORgc2cQB/EINggoipHUFe6C9fuilzGV9x3AWqgmfR1ZTVs1vhiONNK'],
  [40000, 'fm2_lJPEA2tpZMQQ7tVD9W/x7j1ZdwmVNCzb1cK1aHR0cHM6Ly9hcGkuZmx5LmlvL3Yx3AAeAJLNA+gfAJLNA+kfAJLNA+ofAJLNA+sfAJLNA+wfAJLNA+0fAJLNA+4fAJLNA+8fAJLNA/AfAJLNA/EfAJLNA/IfAJLNA/MfAJLNA/QfAJLNA/UfAJLNA/YfxCAoI5LwVRdZmNLAVGZ8wGdCNI8YzaElrDCubu/itCrSQw==', 'fm2_lJPEA2tpZMQQ7tVD9W/x7j1ZdwmVNCzb1cK1aHR0cHM6Ly9hcGkuZmx5LmlvL3Yx3AAgAJLNA+gfAJLNA+kfAJLNA+ofAJLNA+sfAJLNA+wfAJLNA+0fAJLNA+4fAJLNA+8fAJLNA/AfAJLNA/EfAJLNA/IfAJLNA/MfAJLNA/QfAJLNA/UfAJLNA/YfA5GBzZxAH8QgkwEcauBYYwCklc8u0fpBGyfljWgT6y2nr7JtTs/ho+0='],
  [9123456, 'fm2_lJPEA2tpZMQQwhicsXmMuytjcooMh79jD8K1aHR0cHM6Ly9hcGkuZmx5LmlvL3YxkMQgP2BGMFmLEYU3St+WP83pLBL2D2BQkX84Ggk5w23VfoA=', 'fm2_lJPEA2tpZMQQwhicsXmMuytjcooMh79jD8K1aHR0cHM6Ly9hcGkuZmx5LmlvL3YxkgORgc4AizaAH8Qg6XdKo7ItCQNcsVXPr+l5RtI1E12u4+hY5iqEHHd6Lko='],
  [9123456, 'fm2_lJPEA2tpZMQQ43H8MvkVSFITRDxc9vt3NMK1aHR0cHM6Ly9hcGkuZmx5LmlvL3Yx3AAeAJLNA+gfAJLNA+kfAJLNA+ofAJLNA+sfAJLNA+wfAJLNA+0fAJLNA+4fAJLNA+8fAJLNA/AfAJLNA/EfAJLNA/IfAJLNA/MfAJLNA/QfAJLNA/UfAJLNA/YfxCAA8FEf5kehZPUL/m/hbPQ1I+soWkxz667ZnJkKe6xBmw==', 'fm2_lJPEA2tpZMQQ43H8MvkVSFITRDxc9vt3NMK1aHR0cHM6Ly9hcGkuZmx5LmlvL3Yx3AAgAJLNA+gfAJLNA+kfAJLNA+ofAJLNA+sfAJLNA+wfAJLNA+0fAJLNA+4fAJLNA+8fAJLNA/AfAJLNA/EfAJLNA/IfAJLNA/MfAJLNA/QfAJLNA/UfAJLNA/YfA5GBzgCLNoAfxCCyOotp540nOMZMKDcci6GpwGA0ORqjKxiTuTlWdIN0Vg=='],
];
// A login's own proof, which goes along unchanged.
const proof = 'fm2_' + Buffer.concat([Buffer.from([0x94, 0x93, 0xc4, 1, 1, 0xc4, 1, 1, 0xc3, 0xa1]), Buffer.from('x'), Buffer.from([0x90, 0xc4, 32]), Buffer.alloc(32)]).toString('base64');

test("the limit is byte for byte what Fly's library adds, whatever is there already", () => {
  for (const [id, before, after] of made) {
    assert.equal(onlyForApp(`FlyV1 ${before}`, id), `FlyV1 ${after}`);
    assert.equal(onlyForApp(`FlyV1 ${before},${proof}`, id), `FlyV1 ${after},${proof}`);
  }
});

test("one written another way isn't passed over as somebody else's", () => {
  const [id, before] = made[0]!;
  const raw = Buffer.from(before.slice(4), 'base64');
  const at = raw.indexOf('https://') - 1;
  const other = (header: number[]) => 'fm2_' + Buffer.concat([raw.subarray(0, at), Buffer.from(header), raw.subarray(at + 1)]).toString('base64');
  const length = raw[at]! & 0x1f;
  assert.throws(() => onlyForApp(`FlyV1 ${before},${other([0xda, 0, length])}`, id), /can't limit/);
  assert.throws(() => onlyForApp(`FlyV1 ${before},${other([0xc4, length])}`, id), /can't limit/);
  assert.throws(() => onlyForApp(`FlyV1 ${before},${other([0xd9, length])}`, id), /can't limit/, 'two permissions');
  assert.ok(onlyForApp(`FlyV1 ${other([0xd9, length])}`, id));
});

test('a key it could not limit is refused, without quoting it', () => {
  const key = made[0]![1];
  for (const bad of [proof, `${key},${key}`, key.slice(0, -8), key + 'AAAA', 'fo1_wholeaccount', 'fm2_', `fm2_${Buffer.from([0x94, 0xdc]).toString('base64')}`, 'fm2_' + Buffer.alloc(50, 0x91).toString('base64')]) {
    assert.throws(() => onlyForApp(`FlyV1 ${bad}`, 7), /^Error: Fly gave a key Threadbear can't limit to the app, so it wasn't used\.$/);
  }
  for (const id of [0, -1, NaN, 2 ** 40]) assert.throws(() => onlyForApp(`FlyV1 ${key}`, id));
});
