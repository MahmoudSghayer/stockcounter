import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { LanguageSwitcher } from '../../components/LanguageSwitcher';
import { ThemeToggle } from '../../components/ThemeToggle';
import { Icon } from '../../components/ui/Icon';
import { httpsUrl, isSecurePage, phoneAddress, useHttpsPort, useNetworkInfo } from '../scanner/useHttpsInfo';

/** What the tapped thing looks like on the drawn warning page. */
type Target = 'button' | 'link' | 'dialog';

interface ArtProps {
  /** The page's own title (the browser's warning headline). */
  title: string;
  /** The words on the thing to tap. */
  label: string;
  kind: Target;
  step: number;
  describe: string;
}

/**
 * A simple drawing of a phone showing the browser's warning page, with the thing to tap highlighted and numbered. Drawn, not a
 * screenshot: no real site is shown, and it scales and follows the dark theme.
 */
function WarningArt({ title, label, kind, step, describe }: ArtProps) {
  return (
    <svg viewBox="0 0 150 230" role="img" aria-label={describe} className="h-auto w-36 shrink-0 text-slate-700 dark:text-slate-200">
      {/* the phone */}
      <rect x="4" y="4" width="142" height="222" rx="16" className="fill-white stroke-slate-400 dark:fill-slate-900 dark:stroke-slate-500" strokeWidth="3" />
      <rect x="14" y="16" width="122" height="16" rx="8" className="fill-slate-200 dark:fill-slate-700" />
      <circle cx="26" cy="24" r="3.5" className="fill-amber-500" />
      <rect x="36" y="21" width="60" height="6" rx="3" className="fill-slate-400 dark:fill-slate-500" />
      {kind === 'dialog' ? (
        <>
          {/* the page behind, dimmed */}
          <rect x="14" y="40" width="122" height="170" rx="6" className="fill-slate-100 dark:fill-slate-800" />
          <rect x="22" y="100" width="106" height="82" rx="10" className="fill-white stroke-slate-300 dark:fill-slate-950 dark:stroke-slate-600" strokeWidth="1.5" />
          <rect x="32" y="112" width="86" height="6" rx="3" className="fill-slate-300 dark:fill-slate-600" />
          <rect x="32" y="124" width="70" height="6" rx="3" className="fill-slate-300 dark:fill-slate-600" />
          <rect x="30" y="144" width="40" height="26" rx="8" className="fill-slate-200 dark:fill-slate-700" />
          <rect x="76" y="144" width="44" height="26" rx="8" className="fill-indigo-600" />
          <text x="98" y="161" textAnchor="middle" fontSize="8" fontWeight="700" className="fill-white">
            {label}
          </text>
          <rect x="72" y="140" width="52" height="34" rx="11" fill="none" strokeWidth="2.5" strokeDasharray="5 3" className="stroke-amber-500" />
          <Badge cx={124} cy={138} step={step} />
        </>
      ) : (
        <>
          <path d="M75 46 l16 28 h-32 z" className="fill-red-500" />
          <rect x="73.5" y="55" width="3" height="10" rx="1.5" className="fill-white" />
          <circle cx="75" cy="69" r="1.8" className="fill-white" />
          <text x="75" y="92" textAnchor="middle" fontSize="8.5" fontWeight="700" className="fill-current">
            {title}
          </text>
          <rect x="24" y="102" width="102" height="5" rx="2.5" className="fill-slate-300 dark:fill-slate-600" />
          <rect x="30" y="112" width="90" height="5" rx="2.5" className="fill-slate-300 dark:fill-slate-600" />
          <rect x="36" y="122" width="78" height="5" rx="2.5" className="fill-slate-300 dark:fill-slate-600" />
          {kind === 'button' ? (
            <>
              <rect x="30" y="150" width="90" height="30" rx="9" className="fill-indigo-600" />
              <text x="75" y="169" textAnchor="middle" fontSize="9.5" fontWeight="700" className="fill-white">
                {label}
              </text>
              <rect x="25" y="145" width="100" height="40" rx="13" fill="none" strokeWidth="2.5" strokeDasharray="5 3" className="stroke-amber-500" />
              <Badge cx={122} cy={146} step={step} />
            </>
          ) : (
            <>
              <text x="75" y="172" textAnchor="middle" fontSize="9.5" fontWeight="700" textDecoration="underline" className="fill-indigo-600 dark:fill-indigo-300">
                {label}
              </text>
              <rect x="22" y="157" width="106" height="22" rx="9" fill="none" strokeWidth="2.5" strokeDasharray="5 3" className="stroke-amber-500" />
              <Badge cx={124} cy={158} step={step} />
            </>
          )}
        </>
      )}
    </svg>
  );
}

function Badge({ cx, cy, step }: { cx: number; cy: number; step: number }) {
  return (
    <>
      <circle cx={cx} cy={cy} r="9" className="fill-amber-500" />
      <text x={cx} y={cy + 4} textAnchor="middle" fontSize="11" fontWeight="800" className="fill-slate-950">
        {step}
      </text>
    </>
  );
}

function Step({ n, text, art }: { n: number; text: string; art: ArtProps }) {
  const { t } = useTranslation('help');
  return (
    <li className="flex items-start gap-4 rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200 dark:bg-slate-900 dark:ring-slate-700">
      <WarningArt {...art} />
      <div className="min-w-0">
        <p className="text-sm font-bold uppercase tracking-wide text-amber-700 dark:text-amber-300">{t('stepLabel', { n })}</p>
        <p className="mt-1 text-lg leading-snug text-slate-900 dark:text-slate-50">{text}</p>
      </div>
    </li>
  );
}

/**
 * `/help/https`: the first-time screen for a phone that has not trusted this PC's certificate yet. It says what the browser's
 * warning looks like and exactly what to tap (iPhone Safari, Android Chrome). It is public (no login) and is the one page that is
 * NOT redirected to https, so it can be read BEFORE the warning has been passed.
 */
function AddressCard() {
  const { t } = useTranslation('help');
  const network = useNetworkInfo();
  if (!network || (network.host === null && network.ips.length === 0)) return null;
  const nameUrl = network.host ? phoneAddress(network.host, network.httpPort) : null;
  const ipUrls = network.ips.map((ip) => phoneAddress(ip, network.httpPort));
  return (
    <section aria-labelledby="help-address" className="space-y-2 rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200 dark:bg-slate-900 dark:ring-slate-700" data-testid="help-address">
      <h2 id="help-address" className="text-xl font-bold text-slate-900 dark:text-slate-50">
        {t('address.heading')}
      </h2>
      <p className="text-base text-slate-700 dark:text-slate-200">{t('address.sameWifi')}</p>
      {nameUrl ? (
        <>
          <p className="ltr-isolate break-all rounded-xl bg-indigo-50 p-3 text-center font-mono text-xl font-bold text-indigo-900 dark:bg-indigo-950/50 dark:text-indigo-100" data-testid="help-address-name">
            {nameUrl}
          </p>
          {ipUrls.length > 0 ? (
            <p className="text-base text-slate-700 dark:text-slate-200">
              {t('address.fallback')}{' '}
              <span className="ltr-isolate break-all font-mono font-semibold" data-testid="help-address-ip">
                {ipUrls.join('  ')}
              </span>
            </p>
          ) : null}
          <p className="text-sm text-slate-600 dark:text-slate-300">{t('address.android')}</p>
          <p className="text-sm text-slate-600 dark:text-slate-300">{t('address.warningAgain')}</p>
        </>
      ) : (
        <p className="ltr-isolate break-all rounded-xl bg-indigo-50 p-3 text-center font-mono text-xl font-bold text-indigo-900 dark:bg-indigo-950/50 dark:text-indigo-100" data-testid="help-address-ip">
          {ipUrls.join('  ')}
        </p>
      )}
    </section>
  );
}

/** "Add to Home Screen": the app has a manifest and icons, so the phone's own menu makes a one-tap icon that opens full screen. */
function HomeScreenCard() {
  const { t } = useTranslation('help');
  const groups = [
    { key: 'iphone', heading: t('homeScreen.iphone.heading'), steps: [t('homeScreen.iphone.s1'), t('homeScreen.iphone.s2'), t('homeScreen.iphone.s3')] },
    { key: 'android', heading: t('homeScreen.android.heading'), steps: [t('homeScreen.android.s1'), t('homeScreen.android.s2'), t('homeScreen.android.s3')] },
  ];
  return (
    <section aria-labelledby="help-home-screen" className="space-y-3 rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200 dark:bg-slate-900 dark:ring-slate-700" data-testid="help-home-screen">
      <h2 id="help-home-screen" className="text-xl font-bold text-slate-900 dark:text-slate-50">
        {t('homeScreen.heading')}
      </h2>
      <p className="text-base text-slate-700 dark:text-slate-200">{t('homeScreen.intro')}</p>
      {groups.map((group) => (
        <div key={group.key} className="space-y-1.5" data-testid={`help-home-${group.key}`}>
          <h3 className="text-lg font-bold text-slate-900 dark:text-slate-50">{group.heading}</h3>
          <ol className="list-decimal space-y-1 ps-6 text-base text-slate-800 dark:text-slate-100">
            {group.steps.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
        </div>
      ))}
      <p className="text-sm text-slate-600 dark:text-slate-300">{t('homeScreen.note')}</p>
    </section>
  );
}

export default function HttpsHelpPage() {
  const { t } = useTranslation('help');
  const secure = isSecurePage();
  const port = useHttpsPort(!secure);
  return (
    <div className="min-h-dvh bg-gradient-to-b from-indigo-50 to-slate-100 px-4 pb-10 pt-[max(1rem,env(safe-area-inset-top))] dark:from-slate-900 dark:to-slate-950" data-testid="https-help">
      <div className="mx-auto flex w-full max-w-xl items-center justify-between">
        <LanguageSwitcher />
        <ThemeToggle />
      </div>
      <main className="mx-auto mt-4 w-full max-w-xl space-y-6">
        <header className="space-y-2">
          <div className="flex size-14 items-center justify-center rounded-2xl bg-indigo-600 text-white shadow-lg">
            <Icon name="scanner" className="size-8" />
          </div>
          <h1 className="text-3xl font-extrabold text-slate-900 dark:text-slate-50">{t('title')}</h1>
          <p className="text-xl font-semibold text-indigo-800 dark:text-indigo-200">{t('subtitle')}</p>
          <p className="text-base leading-relaxed text-slate-700 dark:text-slate-200">{t('intro')}</p>
        </header>

        <AddressCard />

        <section aria-labelledby="help-iphone" className="space-y-3">
          <h2 id="help-iphone" className="text-xl font-bold text-slate-900 dark:text-slate-50">
            {t('iphone.heading')}
          </h2>
          <ol className="space-y-3">
            <Step n={1} text={t('iphone.s1')} art={{ title: t('iphone.title'), label: t('iphone.art1'), kind: 'button', step: 1, describe: t('illustration') }} />
            <Step n={2} text={t('iphone.s2')} art={{ title: t('iphone.title'), label: t('iphone.art2'), kind: 'link', step: 2, describe: t('illustration') }} />
            <Step n={3} text={t('iphone.s3')} art={{ title: t('iphone.title'), label: t('iphone.art3'), kind: 'dialog', step: 3, describe: t('illustration') }} />
          </ol>
        </section>

        <section aria-labelledby="help-android" className="space-y-3">
          <h2 id="help-android" className="text-xl font-bold text-slate-900 dark:text-slate-50">
            {t('android.heading')}
          </h2>
          <ol className="space-y-3">
            <Step n={1} text={t('android.s1')} art={{ title: t('android.title'), label: t('android.art1'), kind: 'button', step: 1, describe: t('illustration') }} />
            <Step n={2} text={t('android.s2')} art={{ title: t('android.title'), label: t('android.art2'), kind: 'link', step: 2, describe: t('illustration') }} />
          </ol>
        </section>

        <p className="text-sm text-slate-600 dark:text-slate-300">{t('hebrewPhone')}</p>

        <section className="space-y-2 rounded-2xl bg-emerald-50 p-4 ring-1 ring-emerald-200 dark:bg-emerald-950/40 dark:ring-emerald-800">
          <h2 className="text-xl font-bold text-emerald-900 dark:text-emerald-100">{t('then.heading')}</h2>
          <p className="text-base text-emerald-950 dark:text-emerald-50">{t('then.camera')}</p>
          <p className="text-sm text-emerald-900 dark:text-emerald-200">{t('then.once')}</p>
        </section>

        <HomeScreenCard />

        <div className="space-y-3">
          {secure ? (
            <Link to="/scanner" className="flex min-h-16 items-center justify-center rounded-2xl bg-indigo-600 px-6 text-xl font-bold text-white shadow-lg hover:bg-indigo-700" data-testid="help-go">
              {t('go')}
            </Link>
          ) : port !== null ? (
            <a href={httpsUrl(port)} className="flex min-h-16 items-center justify-center rounded-2xl bg-indigo-600 px-6 text-xl font-bold text-white shadow-lg hover:bg-indigo-700" data-testid="help-go">
              {t('go')}
            </a>
          ) : (
            <p className="rounded-2xl bg-slate-100 p-4 text-sm text-slate-700 dark:bg-slate-800 dark:text-slate-200" data-testid="help-go-none">
              {t('goNone')}
            </p>
          )}
          <Link to="/login" className="flex min-h-12 items-center justify-center rounded-xl text-base font-semibold text-indigo-700 hover:underline dark:text-indigo-300">
            {t('back')}
          </Link>
        </div>
      </main>
    </div>
  );
}
