/**
 * Simple PRAGMA user_version migration system.
 * Add new migrations at the end; never edit past ones.
 */
export type Migration = {
  version: number;
  sql: string;
};

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS recipes (
        id TEXT PRIMARY KEY NOT NULL,
        title TEXT NOT NULL,
        description TEXT,
        servings REAL NOT NULL DEFAULT 1,
        source_url TEXT,
        image_uri TEXT,
        notes TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT
      );

      CREATE TABLE IF NOT EXISTS ingredients (
        id TEXT PRIMARY KEY NOT NULL,
        recipe_id TEXT NOT NULL,
        position INTEGER NOT NULL DEFAULT 0,
        name TEXT NOT NULL,
        quantity REAL,
        unit TEXT,
        note TEXT,
        FOREIGN KEY (recipe_id) REFERENCES recipes(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS steps (
        id TEXT PRIMARY KEY NOT NULL,
        recipe_id TEXT NOT NULL,
        position INTEGER NOT NULL DEFAULT 0,
        text TEXT NOT NULL,
        FOREIGN KEY (recipe_id) REFERENCES recipes(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS tags (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL UNIQUE
      );

      CREATE TABLE IF NOT EXISTS recipe_tags (
        recipe_id TEXT NOT NULL,
        tag_id TEXT NOT NULL,
        PRIMARY KEY (recipe_id, tag_id),
        FOREIGN KEY (recipe_id) REFERENCES recipes(id) ON DELETE CASCADE,
        FOREIGN KEY (tag_id) REFERENCES tags(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_ingredients_recipe ON ingredients(recipe_id);
      CREATE INDEX IF NOT EXISTS idx_steps_recipe ON steps(recipe_id);
      CREATE INDEX IF NOT EXISTS idx_recipes_deleted ON recipes(deleted_at);
      CREATE INDEX IF NOT EXISTS idx_recipes_title ON recipes(title);
    `,
  },
  {
    version: 2,
    sql: `
      ALTER TABLE recipes ADD COLUMN total_minutes INTEGER;

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL
      );
    `,
  },
  {
    version: 3,
    sql: `
      ALTER TABLE recipes ADD COLUMN api_source TEXT;
      ALTER TABLE recipes ADD COLUMN api_video_id TEXT;
      ALTER TABLE recipes ADD COLUMN api_channel_title TEXT;
      ALTER TABLE recipes ADD COLUMN api_fetched_at TEXT;
      ALTER TABLE recipes ADD COLUMN api_expires_at TEXT;

      CREATE INDEX IF NOT EXISTS idx_recipes_api_expires ON recipes(api_expires_at);
    `,
  },
  {
    version: 4,
    sql: `
      ALTER TABLE recipes ADD COLUMN servings_unknown INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 5,
    sql: `
      ALTER TABLE recipes ADD COLUMN servings_origin TEXT;
      ALTER TABLE recipes ADD COLUMN minutes_origin TEXT;
      ALTER TABLE recipes ADD COLUMN image_origin TEXT;

      UPDATE recipes
      SET servings_origin = 'api'
      WHERE api_source = 'youtube'
        AND servings_origin IS NULL
        AND servings_unknown = 0;

      UPDATE recipes
      SET minutes_origin = 'api'
      WHERE api_source = 'youtube'
        AND minutes_origin IS NULL
        AND total_minutes IS NOT NULL;

      UPDATE recipes
      SET image_origin = 'api'
      WHERE api_source = 'youtube'
        AND image_origin IS NULL
        AND image_uri IS NOT NULL
        AND length(trim(image_uri)) > 0;
    `,
  },
  {
    version: 6,
    // gemini_video reuses api_channel_title as the model id. No new column.
    sql: `
      CREATE INDEX IF NOT EXISTS idx_recipes_api_source ON recipes(api_source);
    `,
  },
  {
    version: 7,
    // listTags looks up recipe_tags by tag_id; the list sorts live rows by updated_at.
    sql: `
      CREATE INDEX IF NOT EXISTS idx_recipe_tags_tag ON recipe_tags(tag_id);
      CREATE INDEX IF NOT EXISTS idx_recipes_live_updated
        ON recipes(updated_at DESC) WHERE deleted_at IS NULL;
    `,
  },
];

export const LATEST_VERSION = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0;
