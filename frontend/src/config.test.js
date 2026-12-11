/** known-08: PTNOF has no image_qa column, so no data type offers it. */

import { parametersByDataTypeV1, parametersByDataTypeV2 } from './config';

test('no data type offers ptnof', () => {
  for (const params of [...Object.values(parametersByDataTypeV2), ...Object.values(parametersByDataTypeV1)]) {
    expect(params.map((p) => p.value)).not.toContain('ptnof');
  }
});

test('single, coadd and diff offer the same science parameters', () => {
  expect(parametersByDataTypeV2.single).toEqual(parametersByDataTypeV2.coadd);
  expect(parametersByDataTypeV2.diff).toEqual(parametersByDataTypeV2.coadd);
});
