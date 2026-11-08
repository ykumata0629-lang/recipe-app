import {
  API_DERIVED_CHILD_DELETES,
  API_DERIVED_FIELDS,
  clearApiDerivedUpdateSql,
} from './derivedFields';

describe('API-derived field inventory', () => {
  it('is the list purge SQL and child deletes are built from', () => {
    const sql = clearApiDerivedUpdateSql();
    const children = API_DERIVED_CHILD_DELETES.join('\n');
    for (const field of API_DERIVED_FIELDS) {
      if (field === 'servings_text') {
        expect(sql).toContain('servings_unknown');
        continue;
      }
      if (field === 'ingredients' || field === 'steps') {
        expect(children).toContain(field);
        continue;
      }
      expect(sql).toContain(field);
    }
    expect(sql).not.toContain('notes');
    expect(sql).not.toContain('source_url');
    expect(sql).toContain("servings_origin = 'api'");
    expect(sql).toContain("minutes_origin = 'api'");
    expect(sql).toContain("image_origin = 'api'");
  });
});
