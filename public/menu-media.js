const preview = document.getElementById('image-preview');
const previewImage = document.getElementById('image-preview-full');

function prepareMenuImage(image) {
  image.tabIndex = 0;
  image.setAttribute('role', 'button');
  image.setAttribute('aria-label', `View full-size image: ${image.alt}`);
  image.title = 'View full-size image';
}

function prepareAddedImages(node) {
  if (node.nodeType !== Node.ELEMENT_NODE) return;
  if (node.matches('img')) prepareMenuImage(node);
  node.querySelectorAll('img').forEach(prepareMenuImage);
}

new MutationObserver(records => {
  records.forEach(record => record.addedNodes.forEach(prepareAddedImages));
}).observe(document.getElementById('content'), { childList: true, subtree: true });

function showImagePreview(image) {
  previewImage.src = image.src;
  previewImage.alt = image.alt;
  if (!preview.open) preview.showModal();
}

document.addEventListener('click', event => {
  const image = event.target.closest('#content .tile img');
  if (image) showImagePreview(image);
});

document.addEventListener('keydown', event => {
  if ((event.key === 'Enter' || event.key === ' ') && event.target.matches('#content .tile img')) {
    event.preventDefault();
    showImagePreview(event.target);
  }
});

document.getElementById('close-image-preview').addEventListener('click', () => preview.close());
preview.addEventListener('click', event => {
  if (event.target === preview) preview.close();
});
