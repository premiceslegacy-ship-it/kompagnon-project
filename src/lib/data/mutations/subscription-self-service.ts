'use server'

import { requestSelfServiceCancellationForOwner } from './subscription-self-service-server'

/** Seule action serveur exposée : le tenant vient toujours de la session du dirigeant. */
export async function requestSelfServiceCancellation(reason: string) {
  return requestSelfServiceCancellationForOwner(reason)
}
