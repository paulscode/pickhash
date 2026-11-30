import { VersionInfo } from '@start9labs/start-sdk'

export const v_0_1_8_2 = VersionInfo.of({
  version: '0.1.8:2',
  releaseNotes: {
    en_US:
      "The converter prices BTCB2 from NonKYC's BTCB2/USDT market again, or from CoinCodex while NonKYC can't be read. It read Neoxa's market, and the Neoxa exchange was breached and has closed, so BLAKE2b sats had no fiat price. " +
      'A health check that never answers can no longer hold up stopping, updating or restarting Pickhash. StartOS waits for each check to finish before it stops the service, and before this a check stuck waiting inside the container could keep it waiting for good, as it did in Bitcoin Knots (BLAKE2b) Companion. A check still running after one minute is left behind: it shows its last result twice more, then reads "This check has not finished after one minute" (starting, not failure) until it answers.',
  },
  migrations: {
    // Nothing to migrate: a change to the health checks only.
    up: async ({ effects }) => {},
    down: async ({ effects }) => {},
  },
})
