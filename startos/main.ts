import { configJson } from './fileModels/config.json'
import { i18n } from './i18n'
import { sdk } from './sdk'
import { bounded, unanswered, uiPort } from './utils'

export const main = sdk.setupMain(async ({ effects }) => {
  console.info('Starting Pickhash...')

  // The dashboard password is managed on the Configure screen and seeded with a
  // random value on init; hand it to the container so login uses it from boot.
  const cfg = await configJson.read().const(effects)
  const dashboardPassword = cfg?.dashboardPassword || ''

  const mainSub = await sdk.SubContainer.of(
    effects,
    { imageId: 'main' },
    sdk.Mounts.of().mountVolume({
      volumeId: 'main',
      subpath: null,
      mountpoint: '/root',
      readonly: false,
    }),
    'pickhash-sub',
  )

  return sdk.Daemons.of(effects)
    .addDaemon('pickhash', {
      subcontainer: mainSub,
      exec: {
        command: ['docker_entrypoint.sh'],
        env: {
          PORT: String(uiPort),
          DATA_DIR: '/root/data',
          // Which store to point the user at when their Datum Gateway needs updating.
          PICKHASH_PLATFORM: 'startos',
          // On StartOS 0.4.0 the HashGG services are reachable at these host names.
          // Setting them only ENABLES optional auto-discovery; if a HashGG is not
          // installed the probe simply fails and Pickhash stays fully usable.
          HASHGG_HOST: 'hashgg.startos',
          HASHGG_PORT: '3000',
          // Both are named because both can be installed at once and they expose different
          // Datum Gateways. Which one an endpoint is pulled from decides which chain the
          // rented hashrate mines, so Pickhash chooses per algorithm rather than taking
          // whichever answers. Both listen on 3000; the Companion's 3033 on Umbrel is
          // host-facing only.
          HASHGG_COMPANION_HOST: 'hashgg-companion.startos',
          HASHGG_COMPANION_PORT: '3000',
          DASHBOARD_PASSWORD: dashboardPassword,
          // The dashboard is reached over StartOS's encrypted transport, so mark the cookie Secure.
          COOKIE_SECURE: '1',
          // Where to find/change the password in this platform's UI (shown on the
          // login screen): Actions → Configure.
          DASHBOARD_PASSWORD_PATH:
            'Change it in the Pickhash service under Actions → Configure → Dashboard Password.',
        },
      },
      ready: {
        display: i18n('Pickhash Dashboard'),
        fn: bounded(
          () =>
            sdk.healthCheck.checkPortListening(effects, uiPort, {
              successMessage: i18n('The Pickhash dashboard is ready'),
              errorMessage: i18n('The Pickhash dashboard is not ready'),
            }),
          unanswered,
        ),
      },
      requires: [],
    })
    .addHealthCheck('rental-api-reachable', {
      // Advisory only: a remote outage of the rental marketplace must never strand
      // the package, so this check reports reachability without ever failing.
      ready: {
        display: i18n('Rental API Reachable'),
        fn: bounded(async () => {
          try {
            await mainSub.exec([
              'curl',
              '-fsS',
              '-m',
              '8',
              '-o',
              '/dev/null',
              '-I',
              'https://www.miningrigrentals.com',
            ])
            return {
              result: 'success',
              message: i18n('The rental API host is reachable'),
            }
          } catch (e) {
            return {
              result: 'success',
              message: i18n(
                'The rental API host is not reachable (advisory — Pickhash remains available)',
              ),
            }
          }
        }, unanswered),
      },
      requires: ['pickhash'],
    })
})
