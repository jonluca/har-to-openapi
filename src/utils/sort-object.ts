export function sortObject(obj: any): any {
  if (Array.isArray(obj)) {
    return obj.map(sortObject);
  } else if (obj !== null && typeof obj === "object") {
    return Object.fromEntries(
      Object.keys(obj)
        .sort((left, right) => left.localeCompare(right))
        .map((key) => [key, sortObject(obj[key])]),
    );
  }
  return obj;
}
