/** Files written by the system install steps (swap and Node.js). */

/** The `/etc/fstab` entry for a swap file. */
export function fstabSwapLine(file: string): string {
  return `${file} none swap sw 0 0`;
}

/** apt source for one NodeSource Node.js major, trusting only the given keyring file. */
export function nodesourceList(major: number, keyring: string): string {
  return `deb [signed-by=${keyring}] https://deb.nodesource.com/node_${major}.x nodistro main\n`;
}

/**
 * apt preferences: nodejs comes from NodeSource, never from the distribution; any other
 * package the NodeSource repository carries gets 100, below Ubuntu's 500, so it can never
 * replace an Ubuntu package. apt uses the record that names the package before `*`.
 */
export function nodesourcePin(): string {
  return [
    "Package: nodejs",
    "Pin: origin deb.nodesource.com",
    "Pin-Priority: 600",
    "",
    "Package: *",
    "Pin: origin deb.nodesource.com",
    "Pin-Priority: 100",
    "",
  ].join("\n");
}
