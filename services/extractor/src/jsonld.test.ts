import { parseJsonLdRecipe, parseJsonLdRecipes } from './jsonld';

describe('parseJsonLdRecipe', () => {
  it('reads a Recipe from JSON-LD and keeps uncertain amounts null', () => {
    const html = `
      <html><head>
        <script type="application/ld+json">
        {
          "@context": "https://schema.org",
          "@graph": [{
            "@type": "Recipe",
            "name": "Pancakes",
            "description": "Fluffy",
            "recipeYield": "4 servings",
            "totalTime": "PT1H5M",
            "recipeIngredient": ["1-2 cups flour", "salt to taste", "2 tbsp sugar"],
            "recipeInstructions": [
              {"@type": "HowToStep", "text": "1. Mix"},
              {"@type": "HowToSection", "name": "Cook", "itemListElement": [
                {"@type": "HowToStep", "text": "2) Bake"}
              ]}
            ]
          }]
        }
        </script>
      </head></html>
    `;
    const recipe = parseJsonLdRecipe(html);
    expect(recipe).toMatchObject({
      title: 'Pancakes',
      description: 'Fluffy',
      servings: 4,
      totalMinutes: 65,
    });
    expect(recipe?.ingredients.map((item) => [item.name, item.quantity])).toEqual([
      ['flour', null],
      ['salt', null],
      ['sugar', 2],
    ]);
    expect(recipe?.steps.map((step) => step.text)).toEqual(['Mix', 'Bake']);
  });

  it('returns null when no Recipe is present and ignores a yield range', () => {
    expect(parseJsonLdRecipe('<html><script type="application/ld+json">{"@type":"WebPage"}</script></html>')).toBeNull();
    const ranged = parseJsonLdRecipe(
      '<script type="application/ld+json">{"@type":"Recipe","name":"Soup","recipeYield":"2-3 servings","recipeIngredient":["水 100ml"]}</script>',
    );
    expect(ranged?.servings).toBeNull();
    expect(ranged?.ingredients[0]).toMatchObject({ name: '水', quantity: 100, unit: 'ml' });
  });

  it('returns each JSON-LD recipe separately', () => {
    const html = `
      <script type="application/ld+json">
        {"@graph":[
          {"@type":"Recipe","name":"Soup","recipeIngredient":["水 100ml"]},
          {"@type":"Recipe","name":"Bread","recipeIngredient":["粉 200g"]}
        ]}
      </script>
    `;
    const recipes = parseJsonLdRecipes(html);
    expect(recipes.map((recipe) => recipe.title)).toEqual(['Soup', 'Bread']);
    expect(recipes[0]?.ingredients.map((item) => item.name)).toEqual(['水']);
    expect(recipes[1]?.ingredients.map((item) => item.name)).toEqual(['粉']);
    expect(parseJsonLdRecipe(html)?.title).toBe('Soup');
  });

  it('still reads a Recipe that follows ordinary script tags', () => {
    const recipe = JSON.stringify({ '@type': 'Recipe', name: 'R', recipeIngredient: ['塩 1g'] });
    const html = '<script>a</script>'.repeat(21) + `<script type="application/ld+json">${recipe}</script>`;
    const parsed = parseJsonLdRecipes(html);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.title).toBe('R');
  });

  it('parses JSON before HTML entity decoding', () => {
    const recipe = JSON.stringify({
      '@type': 'Recipe',
      name: 'He said &quot;hi&quot;',
      recipeIngredient: ['a'],
    });
    const parsed = parseJsonLdRecipes(`<script type="application/ld+json">${recipe}</script>`);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.title).toBe('He said "hi"');
  });

  it('keeps offsets when İ precedes the script and accepts an unquoted type', () => {
    const recipe = JSON.stringify({
      '@type': 'Recipe',
      name: 'FromLd',
      recipeIngredient: ['塩 1g'],
    });
    const dotted = parseJsonLdRecipe(
      `İ<script type="application/ld+json">${recipe}</script>`,
    );
    expect(dotted?.title).toBe('FromLd');
    const unquoted = parseJsonLdRecipe(
      `<div>İ</div><script type=application/ld+json>${recipe}</script>`,
    );
    expect(unquoted?.title).toBe('FromLd');
    const params = parseJsonLdRecipe(
      `<SCRIPT TYPE='application/ld+json; charset=utf-8'>${recipe}</script>`,
    );
    expect(params?.title).toBe('FromLd');
    const quotedParams = parseJsonLdRecipe(
      `<script type="application/ld+json; charset=utf-8">${recipe}</script>`,
    );
    expect(quotedParams?.title).toBe('FromLd');
    expect(
      parseJsonLdRecipe(`<script type=application/ld+jsonx>${recipe}</script>`),
    ).toBeNull();
    expect(
      parseJsonLdRecipe(`<script datatype="application/ld+json">${recipe}</script>`),
    ).toBeNull();
  });

  it('scans 2MiB of unclosed script tags within the time budget', () => {
    const html = '<script>'.repeat(Math.floor((2 * 1024 * 1024) / 8) - 1);
    const started = Date.now();
    expect(parseJsonLdRecipes(html)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('strips tags and spaces from 200k-char hostile fields in linear time', () => {
    const hostile = [
      '<'.repeat(200_000),
      ' '.repeat(200_000) + 'x',
      '\t '.repeat(100_000) + 'x',
      '<a'.repeat(100_000),
      '<br'.repeat(66_000),
    ];
    for (const field of hostile) {
      const recipe = JSON.stringify({
        '@type': 'Recipe',
        name: `T${field}`,
        description: field,
        recipeIngredient: [field],
        recipeInstructions: field,
      });
      const html = `<script type="application/ld+json">${recipe}</script>`;
      const started = Date.now();
      parseJsonLdRecipes(html);
      expect(Date.now() - started).toBeLessThan(200);
    }
  });

  it('keeps tag and whitespace stripping output unchanged', () => {
    const recipe = JSON.stringify({
      '@type': 'Recipe',
      name: '<b>Miso</b>  \t soup <> x',
      recipeIngredient: ['<span>1 cup</span>   rice  '],
      recipeInstructions: 'Wash<br/>rice   \nCook<p>well</p>done <<i>x</i>',
    });
    const parsed = parseJsonLdRecipe(`<script type="application/ld+json">${recipe}</script>`);
    expect(parsed?.title).toBe('Miso soup <> x');
    expect(parsed?.steps.map((step) => step.text)).toEqual(['Wash', 'rice', 'Cook well', 'done x']);
  });
});
