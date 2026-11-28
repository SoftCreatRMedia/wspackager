export async function mapConcurrent<T, R>(
  items: readonly T[],
  operation: (item: T) => Promise<R>,
  limit = 16
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++
        results[index] = await operation(items[index])
      }
    })
  )
  return results
}
