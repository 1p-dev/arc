/**
 * Structured parser for search query `type`, `filter`, and `sort` parameters.
 *
 * Compiles filter expressions into parameterised SQL predicates over the
 * allowlisted columns of `search_documents` (aliased as `d`), extracts top-level
 * pure `type = "..."` disjunctions so FTS5 and vector search can apply them on
 * the index directly, and validates `sort` clauses against the same column set.
 */

export type ParsedFilter = { sql: string; params: unknown[] };

export type CompiledSearchInputs = {
  typeValues: string[];
  userFilter: ParsedFilter;
  orderBySql: string;
};

/** Thrown when a caller supplies malformed or unsupported search query parameters. */
export class SearchInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SearchInputError";
  }
}

const MAX_FILTER_LENGTH = 4_096;
const MAX_FILTER_COMPARISONS = 64;
const MAX_FILTER_DEPTH = 32;
const MAX_SORT_CLAUSES = 8;
const MAX_TYPE_LENGTH = 64;

const TYPE_TOKEN_RE = /^[A-Za-z0-9_]+$/;

/** Queryable columns on `search_documents`, mapped to canonical `d.<column>` references. */
const SEARCH_DOCUMENT_COLUMN_NAMES = [
  "doc_id",
  "type",
  "source_id",
  "title",
  "body",
  "scope_key",
  "created_at",
  "updated_at",
  "created_at_ts",
  "updated_at_ts",
  "job_id",
  "run_id",
  "task_id",
  "agent_id",
  "workspace_id",
  "workspace_path",
  "skill_key",
  "session_key",
  "session_title",
  "lineage",
  "seq",
  "entry_id",
  "entry_ts",
  "turn_no",
  "chunk_no",
  "chunk_count",
  "message_role",
  "message_speaker",
  "public_chat",
  "message_created_at",
  "tags",
] as const;

const SEARCH_DOCUMENT_COLUMNS: ReadonlyMap<string, string> = new Map(
  SEARCH_DOCUMENT_COLUMN_NAMES.map((name) => [name, `d.${name}`]),
);

type ComparisonOp = "=" | "!=" | ">=" | "<=" | ">" | "<";

const COMPARISON_OPS: ReadonlyMap<string, ComparisonOp> = new Map<string, ComparisonOp>([
  ["=", "="],
  ["!=", "!="],
  [">=", ">="],
  ["<=", "<="],
  [">", ">"],
  ["<", "<"],
]);

type Token =
  | { kind: "lparen" }
  | { kind: "rparen" }
  | { kind: "and" }
  | { kind: "or" }
  | { kind: "op"; value: ComparisonOp }
  | { kind: "ident"; value: string }
  | { kind: "string"; value: string }
  | { kind: "number"; value: number };

type FilterExpr =
  | { kind: "comparison"; field: string; columnSql: string; op: ComparisonOp; value: string | number }
  | { kind: "logical"; op: "AND" | "OR"; left: FilterExpr; right: FilterExpr };

function isWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

function isIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isIdentPart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return isIdentStart(ch) || (code >= 48 && code <= 57);
}

function isDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function readQuotedString(input: string, start: number): { value: string; next: number } {
  const quote = input[start];
  let i = start + 1;
  let out = "";
  while (i < input.length) {
    const ch = input[i];
    if (ch === quote) {
      return { value: out, next: i + 1 };
    }
    if (ch === "\\") {
      if (i + 1 >= input.length) {
        throw new SearchInputError("unterminated escape sequence in filter string");
      }
      const esc = input[i + 1];
      switch (esc) {
        case '"':
        case "'":
        case "\\":
        case "/":
          out += esc;
          i += 2;
          break;
        case "n":
          out += "\n";
          i += 2;
          break;
        case "r":
          out += "\r";
          i += 2;
          break;
        case "t":
          out += "\t";
          i += 2;
          break;
        case "b":
          out += "\b";
          i += 2;
          break;
        case "f":
          out += "\f";
          i += 2;
          break;
        case "u": {
          const hex = input.slice(i + 2, i + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
            throw new SearchInputError("invalid unicode escape in filter string");
          }
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 6;
          break;
        }
        default:
          throw new SearchInputError(`unsupported escape sequence in filter string: \\${esc}`);
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  throw new SearchInputError("unterminated string literal in filter");
}

function tokenizeFilter(input: string): Token[] {
  if (input.length > MAX_FILTER_LENGTH) {
    throw new SearchInputError(`filter exceeds maximum length of ${MAX_FILTER_LENGTH} characters`);
  }

  const tokens: Token[] = [];
  let i = 0;

  while (i < input.length) {
    const ch = input[i];
    if (isWhitespace(ch)) {
      i += 1;
      continue;
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen" });
      i += 1;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen" });
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const { value, next } = readQuotedString(input, i);
      tokens.push({ kind: "string", value });
      i = next;
      continue;
    }

    const twoChar = input.slice(i, i + 2);
    const twoCharOp = COMPARISON_OPS.get(twoChar);
    if (twoCharOp) {
      tokens.push({ kind: "op", value: twoCharOp });
      i += 2;
      continue;
    }
    const oneCharOp = COMPARISON_OPS.get(ch);
    if (oneCharOp) {
      tokens.push({ kind: "op", value: oneCharOp });
      i += 1;
      continue;
    }

    if (isDigit(ch) || (ch === "-" && i + 1 < input.length && isDigit(input[i + 1]))) {
      const start = i;
      if (ch === "-") i += 1;
      while (i < input.length && isDigit(input[i])) i += 1;
      if (i < input.length && input[i] === ".") {
        i += 1;
        if (i >= input.length || !isDigit(input[i])) {
          throw new SearchInputError("invalid number literal in filter");
        }
        while (i < input.length && isDigit(input[i])) i += 1;
      }
      if (i < input.length && (isIdentPart(input[i]) || input[i] === ".")) {
        throw new SearchInputError("invalid number literal in filter");
      }
      const value = Number(input.slice(start, i));
      if (!Number.isFinite(value)) {
        throw new SearchInputError("non-finite number literal in filter");
      }
      tokens.push({ kind: "number", value });
      continue;
    }

    if (isIdentStart(ch)) {
      const start = i;
      while (i < input.length && isIdentPart(input[i])) i += 1;
      const word = input.slice(start, i);
      const upper = word.toUpperCase();
      if (upper === "AND") {
        tokens.push({ kind: "and" });
      } else if (upper === "OR") {
        tokens.push({ kind: "or" });
      } else {
        tokens.push({ kind: "ident", value: word });
      }
      continue;
    }

    throw new SearchInputError(`unexpected character in filter at position ${i}`);
  }

  return tokens;
}

function parseFilterAst(input: string): FilterExpr {
  const tokens = tokenizeFilter(input);
  let pos = 0;
  let comparisons = 0;

  const peek = (): Token | undefined => tokens[pos];

  const parseOr = (depth: number): FilterExpr => {
    let left = parseAnd(depth);
    while (peek()?.kind === "or") {
      pos += 1;
      const right = parseAnd(depth);
      left = { kind: "logical", op: "OR", left, right };
    }
    return left;
  };

  const parseAnd = (depth: number): FilterExpr => {
    let left = parsePrimary(depth);
    while (peek()?.kind === "and") {
      pos += 1;
      const right = parsePrimary(depth);
      left = { kind: "logical", op: "AND", left, right };
    }
    return left;
  };

  const parsePrimary = (depth: number): FilterExpr => {
    if (depth > MAX_FILTER_DEPTH) {
      throw new SearchInputError(`filter exceeds maximum nesting depth of ${MAX_FILTER_DEPTH}`);
    }
    const token = peek();
    if (!token) {
      throw new SearchInputError("unexpected end of filter expression");
    }
    if (token.kind === "lparen") {
      pos += 1;
      const inner = parseOr(depth + 1);
      if (peek()?.kind !== "rparen") {
        throw new SearchInputError("missing closing parenthesis in filter");
      }
      pos += 1;
      return inner;
    }
    return parseComparison();
  };

  const parseComparison = (): FilterExpr => {
    const fieldTok = peek();
    if (!fieldTok || fieldTok.kind !== "ident") {
      throw new SearchInputError("expected field name in filter comparison");
    }
    pos += 1;

    const columnSql = SEARCH_DOCUMENT_COLUMNS.get(fieldTok.value);
    if (!columnSql) {
      throw new SearchInputError(`unknown filter field: ${fieldTok.value}`);
    }

    const opTok = peek();
    if (!opTok || opTok.kind !== "op") {
      throw new SearchInputError(`expected comparison operator after field ${fieldTok.value}`);
    }
    pos += 1;

    const valTok = peek();
    if (!valTok || (valTok.kind !== "string" && valTok.kind !== "number")) {
      throw new SearchInputError(`expected quoted string or number value for field ${fieldTok.value}`);
    }
    pos += 1;

    comparisons += 1;
    if (comparisons > MAX_FILTER_COMPARISONS) {
      throw new SearchInputError(`filter exceeds maximum of ${MAX_FILTER_COMPARISONS} comparisons`);
    }

    return {
      kind: "comparison",
      field: fieldTok.value,
      columnSql,
      op: opTok.value,
      value: valTok.value,
    };
  };

  const ast = parseOr(0);
  if (pos !== tokens.length) {
    throw new SearchInputError("unexpected trailing tokens in filter");
  }
  return ast;
}

function flattenAndConjuncts(expr: FilterExpr): FilterExpr[] {
  if (expr.kind === "logical" && expr.op === "AND") {
    return [...flattenAndConjuncts(expr.left), ...flattenAndConjuncts(expr.right)];
  }
  return [expr];
}

function extractPureTypeDisjunction(expr: FilterExpr): string[] | null {
  if (expr.kind === "comparison") {
    if (
      expr.field === "type" &&
      expr.op === "=" &&
      typeof expr.value === "string" &&
      expr.value.length <= MAX_TYPE_LENGTH &&
      TYPE_TOKEN_RE.test(expr.value)
    ) {
      return [expr.value];
    }
    return null;
  }
  if (expr.op !== "OR") return null;
  const left = extractPureTypeDisjunction(expr.left);
  if (!left) return null;
  const right = extractPureTypeDisjunction(expr.right);
  if (!right) return null;
  return [...left, ...right];
}

function compileExpr(expr: FilterExpr, params: unknown[]): string {
  if (expr.kind === "comparison") {
    params.push(expr.value);
    return `${expr.columnSql} ${expr.op} ?`;
  }
  const leftSql = compileExpr(expr.left, params);
  const rightSql = compileExpr(expr.right, params);
  return `(${leftSql} ${expr.op} ${rightSql})`;
}

/** Validate a standalone `type` query parameter. */
export function parseTypeParam(type: string | undefined): string | undefined {
  if (type === undefined) return undefined;
  const trimmed = type.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_TYPE_LENGTH || !TYPE_TOKEN_RE.test(trimmed)) {
    throw new SearchInputError(`invalid type parameter: ${trimmed.slice(0, MAX_TYPE_LENGTH)}`);
  }
  return trimmed;
}

/** Parse a Meilisearch-style filter expression into a parameterised SQL WHERE clause. */
export function parseMeiliFilter(filter: string | string[] | undefined): ParsedFilter {
  if (!filter) return { sql: "", params: [] };
  const parts = Array.isArray(filter) ? filter : [filter];
  const clauses: string[] = [];
  const params: unknown[] = [];

  for (const raw of parts) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const ast = parseFilterAst(trimmed);
    const clause = compileExpr(ast, params);
    clauses.push(`(${clause})`);
  }

  if (clauses.length === 0) return { sql: "", params: [] };
  return { sql: clauses.join(" AND "), params };
}

/** Parse Meilisearch-style sort strings (e.g. "updated_at_ts:desc") into a SQL ORDER BY clause. */
export function parseSortClauses(sort: string[] | undefined): string {
  if (!sort || sort.length === 0) return "";
  if (sort.length > MAX_SORT_CLAUSES) {
    throw new SearchInputError(`too many sort clauses (max ${MAX_SORT_CLAUSES})`);
  }
  return sort
    .map((entry) => {
      const parts = entry.split(":");
      if (parts.length > 2) {
        throw new SearchInputError(`invalid sort clause: ${entry}`);
      }
      const field = parts[0]?.trim() ?? "";
      const columnSql = SEARCH_DOCUMENT_COLUMNS.get(field);
      if (!columnSql) {
        throw new SearchInputError(`unknown sort field: ${field || "(empty)"}`);
      }
      const rawDirection = parts.length === 2 ? (parts[1]?.trim().toLowerCase() ?? "") : "desc";
      if (rawDirection !== "asc" && rawDirection !== "desc") {
        throw new SearchInputError(`invalid sort direction: ${parts[1] ?? ""}`);
      }
      return `${columnSql} ${rawDirection === "asc" ? "ASC" : "DESC"}`;
    })
    .join(", ");
}

/**
 * Validate and compile `type`, `filterParam`, and `sort` together.
 *
 * When no explicit `type` parameter is given and the filter contains a top-level
 * conjunct made purely of `type = "<token>"` comparisons joined by `OR`, that
 * conjunct is lifted into `typeValues` so FTS5 can filter via `tags:<type>` and
 * vector search via `d.type IN (...)`. Any further type clauses remain in the
 * parameterised SQL WHERE predicate so conjunction semantics are preserved.
 */
export function compileSearchQueryInputs(params: {
  type?: string;
  filterParam?: string;
  sort?: string[];
}): CompiledSearchInputs {
  const validatedType = parseTypeParam(params.type);
  const typeValues: string[] = validatedType ? [validatedType] : [];
  const orderBySql = parseSortClauses(params.sort);

  const rawFilter = params.filterParam?.trim() ?? "";
  if (!rawFilter) {
    return { typeValues, userFilter: { sql: "", params: [] }, orderBySql };
  }

  const ast = parseFilterAst(rawFilter);
  const conjuncts = flattenAndConjuncts(ast);
  const remaining: FilterExpr[] = [];

  for (const conjunct of conjuncts) {
    if (typeValues.length === 0) {
      const extracted = extractPureTypeDisjunction(conjunct);
      if (extracted) {
        for (const value of extracted) {
          if (!typeValues.includes(value)) typeValues.push(value);
        }
        continue;
      }
    }
    remaining.push(conjunct);
  }

  if (remaining.length === 0) {
    return { typeValues, userFilter: { sql: "", params: [] }, orderBySql };
  }

  const sqlParams: unknown[] = [];
  const clauses = remaining.map((expr) => {
    const compiled = compileExpr(expr, sqlParams);
    return remaining.length > 1 ? `(${compiled})` : compiled;
  });

  return {
    typeValues,
    userFilter: { sql: clauses.join(" AND "), params: sqlParams },
    orderBySql,
  };
}
