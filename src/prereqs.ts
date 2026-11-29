/**
 * Packages the competition workflow relies on, recognised by what they register in Pi.
 * No Pi imports.
 */
export const PREREQUISITES = [
	{ name: "custom-pi-subagent-package (git:github.com/NguyenTheMinhDuc2305/pi-subagent-package)", tool: "subagent" },
	{ name: "custom-multi-account-package (git:github.com/NguyenTheMinhDuc2305/multi-account-package)", command: "pool" },
] as const;

/** Names of the required packages that are not loaded, from the tools and commands Pi knows. */
export function missingPrerequisites(tools: readonly string[], commands: readonly string[]): string[] {
	return PREREQUISITES.filter((p) => ("tool" in p ? !tools.includes(p.tool) : !commands.includes(p.command))).map((p) => p.name);
}
