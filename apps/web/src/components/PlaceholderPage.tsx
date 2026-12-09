import { useTranslation } from 'react-i18next';

/** Body of every not-yet-built feature page. Wave 2 replaces the page in its own `features/<name>/` folder. */
export function PlaceholderPage({ title, description }: { title: string; description: string }) {
  const { t } = useTranslation('common');
  return (
    <section className="mx-auto max-w-3xl px-4 py-8">
      <h1 className="text-2xl font-bold text-slate-900 dark:text-slate-50">{title}</h1>
      <p className="mt-2 text-slate-600 dark:text-slate-300">{description}</p>
      <div className="mt-6 rounded-2xl border border-dashed border-slate-300 p-6 text-center text-slate-500 dark:border-slate-700 dark:text-slate-400">
        {t('comingSoon')}
      </div>
    </section>
  );
}
