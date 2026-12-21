/** The player closed or declined the wallet window (e.g. Meteor's "User closed the window before completing the action"). */
export const isCancel = (s: string) => /user (rejected|closed|cancel)|closed the window|wallet closed|cancel|reject|denied/i.test(s);

/** Contract panics arrive wrapped in JSON; pull out the human part. */
export function readable(s: string): string {
  if (isCancel(s) && !/Smart contract panicked/.test(s)) return "You closed the wallet, so nothing was sent.";
  const m = s.match(/Smart contract panicked: ([^"\\]+)/);
  const text = m ? m[1] : s;
  // Plain-language versions of the contract's refusals that a player can actually hit.
  const friendly: [RegExp, string][] = [
    [/^not open\b/, "That lobby was just taken or closed. Looking for another one."],
    [/^expired\b/, "That lobby timed out. Looking for another one."],
    [/^own challenge\b/, "That lobby is yours. Wait for another player to join it."],
    [/^not your turn\b/, "It isn’t your turn yet."],
  ];
  for (const [re, msg] of friendly) if (re.test(text)) return msg;
  return text.slice(0, 240);
}
