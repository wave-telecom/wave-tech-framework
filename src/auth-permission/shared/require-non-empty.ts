export const requireNonEmpty = (value: unknown, name: string, owner: string): string => {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${owner} requires a non-empty ${name}`);
  }
  return value;
};
