// Google API へは GSC_GOOGLE（federated_credentials バインディング）経由で送る。
// バインディングが Authorization を付けるので、このサーバーは鍵もトークンも持たない。

import type { GoogleFetch } from './gsc.js';

export const MISSING_BINDING_MESSAGE =
  'GSC_GOOGLE バインディングがありません。ローカルの wrangler dev では Google に接続できないので、デプロイして確かめてください。';

/** GSC_GOOGLE バインディング経由で Google API を呼ぶ fetch を返す。 */
export function googleFetch(env: { GSC_GOOGLE?: { fetch: GoogleFetch } }): GoogleFetch {
  return async (input, init) => {
    const binding = env.GSC_GOOGLE;
    if (!binding) throw new Error(MISSING_BINDING_MESSAGE);
    return binding.fetch(input, init);
  };
}
