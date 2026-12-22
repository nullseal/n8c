/**
 * Templates for the files `install` writes: systemd units, the n8n env file, the
 * nginx vhost, the qdrant config.
 *
 * Convention:
 * - A template is a plain TypeScript function that takes typed values and
 *   returns the file content as a string. No template engine, no embedded or
 *   external files, so `deno compile` carries them in the binary.
 * - One file per component, named after it (`n8n.ts`, `qdrant.ts`, `nginx.ts`,
 *   `backup.ts`, ...). Each file is owned by that component's implementer; do not
 *   edit another component's template file.
 * - A template never reads the system and never generates secrets. When a file
 *   must hold a secret (the n8n env file holds the database password), the
 *   caller reads the secret and passes it in; the rendered content is then only
 *   ever written with `runner.writeFile` and never logged.
 * - Output is deterministic (same input, same string) so steps can compare it
 *   with the file on disk and stay idempotent. End the content with a newline.
 * - Every value comes from the validated config, which already forbids line
 *   breaks and control characters; templates do not escape.
 * - Unit tests for a template live in that component's module test file.
 *
 * This index exports nothing; import the component file directly.
 */
export {};
