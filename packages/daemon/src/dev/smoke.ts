export const demoSmokeInstruction = 'Check that the Garden README has a project heading.'

export function isDemoSmokeCheck(prompt: string): boolean {
  if (!prompt.startsWith('# Working in Ted as a sub-agent\n')) return false
  const instructions = prompt.split('\n# Your instructions from Ted\n\n')[1]
  if (!instructions?.startsWith('# Instruction check: Smoke\n')) return false
  const block =
    /^The Factory wrote this instruction\..*\n\n(<<<INSTRUCTION [\da-f-]+>>>)\n([^\n]+)\n\1$/m.exec(
      instructions,
    )
  return block?.[2] === demoSmokeInstruction
}
