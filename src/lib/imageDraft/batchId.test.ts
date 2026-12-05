import { newImageBatchId } from './batchId';

describe('newImageBatchId', () => {
  it('pads a short seed into an 11-character id', () => {
    expect(newImageBatchId('gem-1')).toBe('gem-1012345');
    expect(newImageBatchId('imgBatch001extra')).toBe('imgBatch001');
    expect(newImageBatchId('!!!!!!!!')).toBe('0123456789a');
  });
});
