// A one-shot, tab-local handoff. Keep private IDs out of the URL, storage
// and history. The receiving library re-checks scope and validity.
let pending:string|undefined;
export function handOff(node:string){pending=node;}
export function takeSource(){const node=pending;pending=undefined;return node;}
