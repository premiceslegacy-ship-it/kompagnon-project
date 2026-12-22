import { notFound } from 'next/navigation';
import { SarahPreviewClient } from './SarahPreviewClient';

export default async function SarahPreviewPage({ searchParams }: { searchParams: Promise<{ s?: string }> }) {
  if (process.env.NODE_ENV !== 'development' || process.env.OPERATOR_MODE === 'true') {
    notFound();
  }
  const { s } = await searchParams;
  const scenario = s === 'brief' || s === 'conversation' ? s : 'accueil';
  return <SarahPreviewClient scenario={scenario} />;
}
