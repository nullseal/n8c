// A workflow's tags, by name. The files hold them in the workflow's metadata.json. No
// `tags` there says nothing about them: n8n's are left alone. An empty list means none.

const MAX_LENGTH = 24; // n8n's limit

// The tags a body names, sorted and without repeats; undefined when it says nothing. A
// release by an older n8c may hold the tags of a raw n8n export (objects), which that
// n8c never used: they say nothing either.
export function tagsOf(body: unknown): string[] | undefined {
  const tags = (body as any)?.tags;
  if (!Array.isArray(tags) || !tags.every((t) => typeof t === 'string')) return undefined;
  return [...new Set<string>(tags)].sort();
}

// What a stored version says. `tagsOnN8n` holds the tags n8n had for a workflow whose files
// named none: they matter to files that name tags by now, and to no others.
export const ON_N8N = 'tagsOnN8n';
export function storedTags(body: any, declared: string[] | undefined): string[] | undefined {
  return tagsOf(body) ?? (declared ? tagsOf({ tags: body?.[ON_N8N] }) : undefined);
}
export function withStoredTags(body: any, declared: string[] | undefined, onN8n: string[] | undefined): any {
  const { tags: _tags, [ON_N8N]: _onN8n, ...rest } = body;
  return { ...rest, ...(declared ? { tags: declared } : onN8n ? { [ON_N8N]: onN8n } : {}) };
}

// The same for a workflow as n8n answers it. Undefined when it has no `tags`, which is
// how an n8n with tags turned off answers.
export const serverTags = (w: any): string[] | undefined => (Array.isArray(w?.tags) ? tagsOf({ tags: w.tags.map((t: any) => t?.name) }) : undefined);

export const sameTags = (a: string[] | undefined, b: string[] | undefined): boolean => JSON.stringify(a) === JSON.stringify(b);

// What the files say and n8n has: a difference only where both say something.
export function tagChange(want: string[] | undefined, have: string[] | undefined): { add: string[]; remove: string[] } | undefined {
  if (!want || !have || sameTags(want, have)) return undefined;
  return { add: want.filter((t) => !have.includes(t)), remove: have.filter((t) => !want.includes(t)) };
}

// Names n8n would refuse (it answers "Tag already exists" to those as well) or change.
export function tagProblems(label: string, body: unknown): string[] {
  const tags = (body as any)?.tags;
  if (tags === undefined) return [];
  const names = tagsOf(body);
  if (!names) return [`${label}: tags in metadata.json must be a list of names, such as ["billing"]`];
  return names.flatMap((name) => {
    if (name.trim() === '') return [`${label}: a tag is empty`];
    if (name !== name.trim()) return [`${label}: tag ${JSON.stringify(name)} starts or ends with a space, which n8n removes — write it without`];
    // n8n counts a character outside the basic plane once, and no variation selector.
    const length = [...name.replace(/[\uFE0E\uFE0F]/g, '')].length;
    return length > MAX_LENGTH ? [`${label}: tag ${JSON.stringify(name)} has ${length} characters, and n8n takes at most ${MAX_LENGTH}`] : [];
  });
}
