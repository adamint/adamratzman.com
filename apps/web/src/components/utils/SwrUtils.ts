import { apiUrl } from '../../api/apiUrl';

export async function fetcher(url: string) {
  const response = await fetch(apiUrl(url));
  if (!response.ok) {
    throw new Error(`Request failed with status ${response.status}.`);
  }

  return response.json();
}