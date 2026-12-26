/** Return the sale tags in a well-formed form query without a leading question mark. */
export function tags(query) {
  const sales = [];
  for (const field of query.replaceAll('+', ' ').split('&')) {
    const separator = field.indexOf('=');
    if (separator < 0 || decodeURIComponent(field.slice(0, separator)) !== 'tag') continue;
    const value = decodeURIComponent(field.slice(separator + 1));
    if (value.startsWith('sale:')) sales.push(value);
  }

  return sales;
}
