// Use the game's authenticated sandbox route when an online session is active.
export async function loadCatalogue(request, fetcher = fetch) {
  const response = await fetcher(request.url, { headers: request.headers, cache: 'default' });
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) throw new Error('The map data needs a game login with a player online in this world (sandbox or game world). Sign in again, then reload.');
    throw new Error(`The map editor data could not load (HTTP ${response.status}). Check the server asset release, then try again.`);
  }
  let data;
  try { data = await response.json(); } catch { throw new Error('The server did not return valid map editor data.'); }
  if (!Array.isArray(data?.maps) || !data.spriteModels || !data.charmap) throw new Error('The map editor data is incomplete. Check the server asset release.');
  return data;
}
