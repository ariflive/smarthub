export const pageSize = 8

export function Pagination({ label, page, count, onChange }: {
  label: string
  page: number
  count: number
  onChange: (page: number) => void
}) {
  if (count <= 1) return null
  function control(text: string, destination: number, disabled: boolean) {
    return <button type="button" className="control" disabled={disabled}
      onClick={() => onChange(destination)}>{text}</button>
  }
  const start = Math.max(1, Math.min(page - 2, count - 4))
  const end = Math.min(count, start + 4)
  return <nav className="pagination" aria-label={label}>
    {control('First', 1, page <= 1)}
    {control('Previous', page - 1, page <= 1)}
    {start > 1 && <span aria-hidden="true">…</span>}
    {Array.from({ length: end - start + 1 }, (_, i) => {
      const number = start + i
      return <button key={number} className="control" type="button" aria-label={`Page ${number}`}
        aria-current={page === number ? 'page' : undefined} disabled={page === number}
        onClick={() => onChange(number)}>{number}</button>
    })}
    {end < count && <span aria-hidden="true">…</span>}
    {control('Next', page + 1, page >= count)}
    {control('Last', count, page >= count)}
  </nav>
}
