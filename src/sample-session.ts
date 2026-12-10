import { validateStack, type FilmStack, type Sample } from "./stack.ts";

export function sampleArchive() {
  const stacks: FilmStack[] = [];
  function reference(sample: Sample) {
    if (typeof sample === "string") return sample;
    let index = stacks.indexOf(sample);
    if (index < 0) index = stacks.push(sample) - 1;
    return { stack: index };
  }
  return { stacks, reference };
}

export function sampleReader(version: unknown, archive: unknown) {
  if (version !== 1 && version !== 2) throw Error("未対応のセッション形式です。");
  if (version === 2 && (!Array.isArray(archive) || archive.length > 14))
    throw Error("保存された薄膜試料の一覧を読み込めません。");
  const stacks = version === 2 ? (archive as unknown[]).map(validateStack) : [];
  return (ref: unknown): Sample => {
    if (ref === "film" || ref === "silicon") return ref;
    if (version === 2 && ref && typeof ref === "object" && "stack" in ref) {
      const i = ref.stack;
      if (typeof i === "number" && Number.isInteger(i) && i >= 0 && i < stacks.length)
        return stacks[i];
    }
    throw Error("保存された薄膜試料への参照が不正です。");
  };
}
