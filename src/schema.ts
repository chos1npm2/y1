import type { Args, Json } from "./types.ts";

const typeOf = (v: Json | undefined) =>
  v === null ? "null" : Array.isArray(v) ? "array" : typeof v;

/** JSON Schema 的一个小子集：type / required / properties / items / enum / minimum / maximum。返回错误信息或 null。 */
export function validateArgs(schema: Args, value: Json, path = "参数"): string | null {
  const type = schema["type"];
  if (typeof type === "string") {
    const actual = typeOf(value);
    const ok = type === "integer" ? Number.isInteger(value) : type === actual;
    if (!ok) return `${path} 应为 ${type}，实际为 ${actual}`;
  }
  if (Array.isArray(schema["enum"]) && !schema["enum"].includes(value)) return `${path} 不在允许的取值中`;
  if (typeof value === "number") {
    if (typeof schema["minimum"] === "number" && value < schema["minimum"]) return `${path} 小于 ${schema["minimum"]}`;
    if (typeof schema["maximum"] === "number" && value > schema["maximum"]) return `${path} 大于 ${schema["maximum"]}`;
  }
  if (Array.isArray(value)) {
    if (schema["items"]) for (const [i, v] of value.entries()) {
      const e = validateArgs(schema["items"] as Args, v, `${path}[${i}]`);
      if (e) return e;
    }
  } else if (value && typeof value === "object") {
    for (const r of (schema["required"] as string[] | undefined) ?? []) if (!Object.hasOwn(value, r)) return `${path} 缺少 ${r}`;
    for (const [k, sub] of Object.entries((schema["properties"] as Args | undefined) ?? {})) {
      if (!Object.hasOwn(value, k)) continue;
      const e = validateArgs(sub as Args, value[k]!, `${path}.${k}`);
      if (e) return e;
    }
  }
  return null;
}
