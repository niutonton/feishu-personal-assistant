export function chooseArtifact(previousIds, currentIds, selectedId) {
  const addedIds = previousIds
    ? currentIds.filter(id => !previousIds.has(id))
    : [];
  if (addedIds.length) return { selectedId: addedIds.at(-1), added: true };
  if (currentIds.includes(selectedId)) return { selectedId, added: false };
  return { selectedId: currentIds.at(-1), added: false };
}
