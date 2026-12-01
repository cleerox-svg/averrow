export const DATA_SCRIPT_TYPES: string[];
export interface Attr { name: string; value: string | null }
export interface ScriptEl {
  start: number; end: number; attrs: string; attrList: Attr[];
  src: string | undefined; type: string; body: string; executable: boolean; data: boolean;
}
export function parseAttrs(attrs: string): Attr[];
export function findScripts(html: string): ScriptEl[];
export function findInlineScriptViolations(html: string): string[];
export function contentHash(source: string): string;
export function cspHash(source: string): string;
export function externalizeInlineScripts(
  html: string,
  opts: { prefix?: string; urlBase?: string; emit: (fileName: string, source: string) => void },
): string;
export function decodeEntities(value: string): string;
