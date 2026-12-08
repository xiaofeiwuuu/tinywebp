import { TinyWebpError, type CompressOptions } from 'tinywebp';
import { createWorkerPool } from 'tinywebp/worker';

const pool = createWorkerPool({ timeoutMs: 60_000 });

const drop = document.querySelector<HTMLDivElement>('#drop')!;
const fileInput = document.querySelector<HTMLInputElement>('#file')!;
const formatSelect = document.querySelector<HTMLSelectElement>('#format')!;
const maxWidthInput = document.querySelector<HTMLInputElement>('#maxWidth')!;
const rows = document.querySelector<HTMLTableSectionElement>('#rows')!;

const formatSize = (bytes: number): string =>
  bytes < 1024 * 1024
    ? `${(bytes / 1024).toFixed(1)} KB`
    : `${(bytes / 1024 / 1024).toFixed(2)} MB`;

function readOptions(): CompressOptions {
  const options: CompressOptions = { format: formatSelect.value as CompressOptions['format'] };
  if (maxWidthInput.value) options.maxWidth = Number(maxWidthInput.value);
  return options;
}

async function handle(file: File): Promise<void> {
  const row = rows.insertRow(0);
  const cells = Array.from({ length: 6 }, () => row.insertCell());
  cells[1].textContent = file.name;
  cells[2].textContent = formatSize(file.size);
  cells[3].textContent = '压缩中…';

  try {
    const result = await pool.compress(file, readOptions());
    const blob = new Blob([result.data], { type: result.mimeType });
    const url = URL.createObjectURL(blob);

    const preview = document.createElement('img');
    preview.src = url;
    cells[0].append(preview);
    cells[3].textContent = `${formatSize(result.size)}（${result.width}×${result.height}）`;
    cells[4].textContent = result.optimized
      ? `${((1 - result.ratio) * 100).toFixed(1)}%`
      : '已是最优，保留原图';

    const link = document.createElement('a');
    link.href = url;
    link.download = `${file.name.replace(/\.[^.]+$/, '')}.min.${result.extension}`;
    link.textContent = '下载';
    cells[5].append(link);
  } catch (error) {
    cells[3].className = 'error';
    cells[3].textContent =
      error instanceof TinyWebpError ? `${error.code}: ${error.message}` : String(error);
  }
}

function handleAll(files: FileList | null | undefined): void {
  for (const file of files ?? []) void handle(file);
}

drop.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => {
  handleAll(fileInput.files);
  fileInput.value = '';
});
drop.addEventListener('dragover', (event) => {
  event.preventDefault();
  drop.classList.add('over');
});
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (event) => {
  event.preventDefault();
  drop.classList.remove('over');
  handleAll(event.dataTransfer?.files);
});
