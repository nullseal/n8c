/** One line of a status report. */
export interface CheckItem {
  name: string;
  ok: boolean;
  detail: string;
  /** With `ok` false: something to know about, which fails nothing. */
  warning?: true;
}

export function item(name: string, ok: boolean, detail: string): CheckItem {
  return { name, ok, detail };
}
