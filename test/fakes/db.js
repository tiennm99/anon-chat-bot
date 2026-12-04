// The subset of the platform's `sdk/db` schema DSL this repo uses, enough to
// load the real `tgcloud/schema.js` and turn it into SQLite DDL for tests.
// Anything outside the subset is missing on purpose, so a schema change that
// needs more fails here first. The platform's own migrator stays the
// authority for the deployed DDL.

/**
 * A literal SQL fragment. Schema contexts (DEFAULT, CHECK, index WHERE)
 * take no parameters, so interpolated values are refused.
 * @typedef {{ sqlText: string }} SqlFragment
 */

/**
 * @param {TemplateStringsArray} strings
 * @param {...unknown} values
 * @returns {SqlFragment}
 */
export function sql(strings, ...values) {
  if (values.length > 0) throw new Error('the fake schema DSL takes literal sql only');
  return { sqlText: strings.join('') };
}

/**
 * Renders a DEFAULT value. An expression is wrapped in parentheses, as
 * SQLite requires; a fragment that already has them is kept as written.
 * @param {unknown} value
 * @returns {string}
 */
function literal(value) {
  if (value && typeof value === 'object' && 'sqlText' in value) {
    const expr = String(value.sqlText);
    return expr.startsWith('(') && expr.endsWith(')') ? expr : `(${expr})`;
  }
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return `'${value.replace(/'/g, "''")}'`;
  throw new Error(`unsupported default: ${String(value)}`);
}

/** A column declaration with the platform's chainable modifiers. */
class Column {
  /**
   * @param {'INTEGER' | 'TEXT'} type
   * @param {string} name
   */
  constructor(type, name) {
    this.type = type;
    this.name = name;
    /** @type {string[]} */
    this.mods = [];
  }

  /**
   * @param {{ autoIncrement?: boolean }} [opts]
   * @returns {this}
   */
  primaryKey(opts = {}) {
    this.mods.push(opts.autoIncrement ? 'PRIMARY KEY AUTOINCREMENT' : 'PRIMARY KEY');
    return this;
  }

  /** @returns {this} */
  notNull() {
    this.mods.push('NOT NULL');
    return this;
  }

  /**
   * @param {unknown} value
   * @returns {this}
   */
  default(value) {
    this.mods.push(`DEFAULT ${literal(value)}`);
    return this;
  }

  /** @returns {string} */
  ddl() {
    return [this.name, this.type, ...this.mods].join(' ');
  }
}

/**
 * @param {string} name
 * @returns {Column}
 */
export function integer(name) {
  return new Column('INTEGER', name);
}

/**
 * @param {string} name
 * @returns {Column}
 */
export function text(name) {
  return new Column('TEXT', name);
}

/**
 * @param {string} name
 * @param {SqlFragment} expr
 * @returns {{ kind: 'check', name: string, expr: SqlFragment }}
 */
export function check(name, expr) {
  return { kind: 'check', name, expr };
}

/**
 * @param {{ columns: Column[] }} opts
 * @returns {{ kind: 'primaryKey', columns: Column[] }}
 */
export function primaryKey({ columns }) {
  return { kind: 'primaryKey', columns };
}

/** An index declaration: `index(name).on(...cols).where(sql)`. */
class Index {
  /**
   * @param {string} name
   * @param {boolean} unique
   */
  constructor(name, unique) {
    this.kind = 'index';
    this.name = name;
    this.unique = unique;
    /** @type {Column[]} */
    this.columns = [];
    /** @type {SqlFragment | null} */
    this.predicate = null;
  }

  /**
   * @param {...Column} columns
   * @returns {this}
   */
  on(...columns) {
    this.columns = columns;
    return this;
  }

  /**
   * @param {SqlFragment} predicate
   * @returns {this}
   */
  where(predicate) {
    this.predicate = predicate;
    return this;
  }
}

/**
 * @param {string} name
 * @returns {Index}
 */
export function index(name) {
  return new Index(name, false);
}

/**
 * @param {string} name
 * @returns {Index}
 */
export function uniqueIndex(name) {
  return new Index(name, true);
}

/**
 * A declared table.
 * @typedef {object} Table
 * @property {string} tableName
 * @property {Column[]} columns
 * @property {Array<ReturnType<typeof check> | ReturnType<typeof primaryKey> | Index>} extras
 */

/**
 * @param {string} name
 * @param {Record<string, Column>} columns keyed by property name
 * @param {(t: Record<string, Column>) => Record<string, unknown>} [extras]
 * @returns {Table}
 */
export function table(name, columns, extras) {
  return {
    tableName: name,
    columns: Object.values(columns),
    extras: extras ? /** @type {Table['extras']} */ (Object.values(extras(columns))) : [],
  };
}

/**
 * Returns the DDL statements that create the given tables and their indexes.
 * @param {unknown[]} exports a schema module's exports; non-tables are skipped
 * @returns {string[]}
 */
export function schemaDdl(exports) {
  const tables = /** @type {Table[]} */ (exports.filter((e) => e && typeof e === 'object' && 'tableName' in e));
  /** @type {string[]} */
  const out = [];
  for (const t of tables) {
    const lines = t.columns.map((c) => c.ddl());
    /** @type {Index[]} */
    const indexes = [];
    for (const x of t.extras) {
      if (x.kind === 'check') lines.push(`CONSTRAINT ${x.name} CHECK (${x.expr.sqlText})`);
      else if (x.kind === 'primaryKey') lines.push(`PRIMARY KEY (${x.columns.map((c) => c.name).join(', ')})`);
      else if (x.kind === 'index') indexes.push(x);
      else throw new Error('unsupported table extra');
    }
    out.push(`CREATE TABLE ${t.tableName} (\n  ${lines.join(',\n  ')}\n)`);
    for (const i of indexes) {
      const where = i.predicate ? ` WHERE ${i.predicate.sqlText}` : '';
      out.push(`CREATE ${i.unique ? 'UNIQUE ' : ''}INDEX ${i.name} ON ${t.tableName} `
        + `(${i.columns.map((c) => c.name).join(', ')})${where}`);
    }
  }
  return out;
}
