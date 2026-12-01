import { VersionInfo } from '@start9labs/start-sdk'

export const v_0_1_8_3 = VersionInfo.of({
  version: '0.1.8:3',
  releaseNotes: {
    en_US:
      "The converter prices BTCB2 again. NonKYC renamed the coin's ticker from BTCB2 to XBT on 2026-12-01, and its old BTCB2/USDT market stopped answering, so the price came from CoinCodex alone. It now reads NonKYC's XBT/USDT market, and only while NonKYC names that market Bitcoin Blake2B, so a ticker later given to another coin is never read as this one. The converter's source line shows the pair as XBT/USDT, the name NonKYC lists it under.",
  },
  migrations: {
    // Nothing to migrate: the price source only.
    up: async ({ effects }) => {},
    down: async ({ effects }) => {},
  },
})
