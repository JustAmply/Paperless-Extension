export const DATA_CHANGES_CHANNEL = 'paperless-upload-data-changes';

export type DataChange = 'jobs' | 'sources' | { jobId: string };

let changes: BroadcastChannel | undefined;

export function notifyChange(change: DataChange): void {
  changes ??= new BroadcastChannel(DATA_CHANGES_CHANNEL);
  changes.postMessage(change);
}
