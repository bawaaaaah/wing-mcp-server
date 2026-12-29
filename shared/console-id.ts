/** The two consoles: "A" (this server's, the top-level `host`) and "B" (the Sync settings' peer). */
export const CONSOLE_IDS = ["A", "B"] as const;
export type ConsoleId = (typeof CONSOLE_IDS)[number];
