import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { canonicalize } from '../src/contract-foundation/canonical-json.js';
import { integrityValue } from '../src/contract-foundation/contract-foundation.js';
import { reduceObservationTies } from '../src/domain/observation-compute.js';

test('selected canonicalizer accepts UTF-16 and exceptional JS values', () => {
  const sparse = Array(3); sparse[1] = null;
  const vectors = [
    null, undefined, true, '', -0, 1e21, 1e-7, 0.000001, Number.MAX_VALUE,
    Number.MIN_VALUE, Number.NaN, Infinity, '\ud800', '\udfff',
    { '\ue000': 1, '\u{10000}': 2, '\ud800': 3, '\udfff': 4, '\u0000': 5 },
    { '10': 1, '2': 2, 'a': ['\n', '\r', '\t', '"', '\\', '\u{1f600}', null] },
    { a: undefined, b: null }, sparse, new Date(0),
    { deep: Array.from({length: 10}, (_, i) => ({ i, z: [i, i / 7], a: true })) },
    'x'.repeat(2 * 1024 * 1024),
  ];
  // Exact canonical SHA and envelope integrity from the deployed indexed baseline.
  const expected = [
    ["74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b","6249b4342807e21dc4fab6c9a7491cd270141317a3716f94fa24ba6f75cac9c5"],
    [null,"251ff25c817d068e6545e0901f8b37e9699a1d170a5a21021e0da12e15f5c7cd"],
    ["b5bea41b6c623f7c09f1bf24dcae58ebab3c0cdd90ad966bc43a45b44867e12b","9be8a72031c90f96a151914ba4e2f4d8905ac7189702648bc82e8591e42bb157"],
    ["12ae32cb1ec02d01eda3581b127c1fee3b0dc53572ed6baf239721a03d82e126","f09aac19a10d1b25c87632a24f51eefa29961eed8d65c5e5245a315bd3eb99ad"],
    ["5feceb66ffc86f38d952786c6d696c79c2dbc239dd4e91b46729d73a27fb57e9","7fb73fbf722c306ee4ba286fde4dfbf244a5b32dcc267abb65c8ddb43eb484da"],
    ["241c4643fa70b1dcde1205b71be4e3bebb17e9f880c8e1a33d0ead6c27271d3c","3f6951857bc83dc710d87502d9c5977a029ec5f499b08262dfae0eac462bf8c6"],
    ["5b33e02f2c5103a05d32f6ba9cb058294452bfbf393967f68bb30c1bdcbbab22","2cac94d307f3188dd430c2deb7e36d163cc992ca5af58fd6dad2531dba928cb5"],
    ["159fb29a827ad04b260aa6c8ab6d8637f8f2b38af5c4f3cb49d6a21205e040f8","4344624e6611404934a9f9c26386944670d96ea03144d37883a45667fdce98fe"],
    ["c2784e1abd6317452708f3fbf9641c16b959561bc621a1d408c23a20aa2cb585","2a2ffb422bb367f4bd83c940b49052f6d33a4da11025996d519199dd9dd4783c"],
    ["c46e7ca1be4c8734f373a56530787288fa2058d73d07855e9247e949f811a42a","2500fde90de1df393bcea4b6ed5606398e3ddc96d9e9b788b9cd0c845cd3f294"],
    ["74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b","6249b4342807e21dc4fab6c9a7491cd270141317a3716f94fa24ba6f75cac9c5"],
    ["74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b","6249b4342807e21dc4fab6c9a7491cd270141317a3716f94fa24ba6f75cac9c5"],
    ["8c0c59dd0d275aadcd462a5fe12eb352cbdfeaf961eae4f85a4660521df7d2f5","e03633856d610a72ee383e36cf1ce11ee6ca0443281f3de2a19a430eb3a8f04f"],
    ["aa68369aff102de57c3da5ad0dd5c24149f811b4afcd13c55f2da895bd15c782","d8d1bfe8b0e095d1b38b4d1d6d8dbf47b6f9b164c89d6ff1c9ec2ef9a4b03dd2"],
    ["97d299eefef793f7e04ae11dac99147a3b0436716681930f6f12cf6e97465386","198e1d45b3e2bb64d1763f1c0a5176fe8e5db0ba08099e274e4532188397d800"],
    ["096fa35fd9a96e1aeb5e0a4b53bf76b9004d474d784fd19caeea1debf51b50b5","f37e9209fa85ec7c59cd5d2c4905b71b07f7307401c7c3b75199e3425ccd0845"],
    ["1bd7135b0bad947188e8aa54a422c973ed6c0d2062b3ee890a15cf633d074560","ab779a791704debe067305fefe1cad3df3150df8eda80576089be0c2c7838009"],
    ["9968c9cf6a0d0f0d1bfa5753dcce09c656fd212825cee0ea3171d73e0f1e7cae","1378e3382c1892d1960d6bd74dc9bdf449c31f4f2114c7874e590dc63d8da86a"],
    ["44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a","154b439b86d88bfc1bdeb19388887cb4530c215d328d9842fe6563357942a984"],
    ["976c99e17b6d638879f56520322a3e875ddb8656f09781eba9cd8356a95f2a35","bffe47e9453fdb7c668a5f243ef9a6158d7b663fca68c23eb6aa97b737440127"],
    ["0314a9c40507c565fa85c44fb6bce895e00955318a66c97e5abc155cc2b89dcd","8731a7d4d11895aef00b3e0b0f792e55c046fb0fbfd0502b242310be744cf1a7"],
  ];
  assert.equal(vectors.length, expected.length);
  for (const [index,value] of vectors.entries()) {
    const canonical = canonicalize(value);
    const digest = canonical === undefined ? null : createHash('sha256').update(canonical).digest('hex');
    const envelope = { payload: { value }, integrity: { value: 'pending' } };
    assert.deepEqual([digest, integrityValue(envelope)], expected[index]);
  }
});

test('latest ties retain first position and last representative across large and exceptional JS inputs', () => {
  const time = '2026-01-01T00:00:01.000Z';
  const old = '2026-01-01T00:00:00.000Z';
  const records = Array.from({length: 8200}, (_, i) => ({
    recordId: String(i), eventTime: i % 9 === 3 ? old : time,
    payload: { value: i % 3 === 0 ? { b: 2, a: 1 } : i % 3 === 1 ? 0 : { a: 1, b: 2 } },
  }));
  records.splice(5000, 0, { recordId: 'missing', eventTime: time, payload: {} });
  records.push({ recordId: 'late', eventTime: old, payload: { value: 'old' } });
  const latest = records.filter(record => record.eventTime === time);
  const expected = new Map(latest.map(record => [canonicalize(record.payload.value), record]));
  const { selected, values } = reduceObservationTies(records);
  assert.equal(selected, latest.at(-1));
  assert.deepEqual([...values], [...expected]);
  const indexed = reduceObservationTies(latest, true);
  assert.equal(indexed.selected, selected);
  assert.deepEqual([...indexed.values], [...expected]);
});

test('tie reducer retains representatives with large values', () => {
  const value = 'x'.repeat(1024 * 1024);
  const huge = value.repeat(3);
  const records = [value, 'B', huge, 'B', value].map((v, i) => ({
    recordId: String(i), eventTime: '2026-01-01T00:00:00.000Z', payload: { value: v },
  }));
  const { selected, values } = reduceObservationTies(records);
  assert.equal(selected, records[4]);
  assert.deepEqual([...values.values()], [records[4], records[3], records[2]]);
});
