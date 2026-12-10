import * as Comlink from 'comlink';
import { readPublicDataset } from './readDataset';

export type DicomDatasetWorker = {
  readPublicDataset: typeof readPublicDataset;
};
Comlink.expose({ readPublicDataset });
