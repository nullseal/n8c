/** One line of a status report. */
export interface CheckItem {
  name: string;
  ok: boolean;
  detail: string;
}

export function item(name: string, ok: boolean, detail: string): CheckItem {
  return { name, ok, detail };
}
