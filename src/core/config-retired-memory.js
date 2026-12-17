// Retire only obsolete configuration; existing on-disk memory files are untouched.
const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export function removeRetiredMemoryConfig(out) {
  delete out.memory;
  delete out.livingMemory;
  delete out.personalityMemory;
  delete out.multimodalContextPilot;
  delete out.relationshipPilot;
  if (isPlainObject(out.humanize)) delete out.humanize.relationship;
  if (isPlainObject(out.characterLife)) delete out.characterLife.aliases;
  if (out.conversation?.mode === 'perception') out.conversation.mode = 'legacy';
  if (isPlainObject(out.conversation?.groupModes)) {
    for (const [group, mode] of Object.entries(out.conversation.groupModes)) {
      if (mode === 'perception') delete out.conversation.groupModes[group];
    }
  }
  for (const mode of ['balanced', 'aggressive']) {
    const limits = out.tokenSaver?.limits?.[mode];
    if (!isPlainObject(limits)) continue;
    delete limits.handoffMaxChars;
    delete limits.memoryBlockChars;
  }
}
