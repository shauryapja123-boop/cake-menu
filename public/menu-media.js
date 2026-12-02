const preview = document.getElementById('image-preview');
const previewImage = document.getElementById('image-preview-full');

function prepareMenuImage(image) {
  let frame = image.closest('.product-image-frame');
  if (!frame) {
    frame = document.createElement('div');
    frame.className = 'product-image-frame';
    image.parentNode.insertBefore(frame, image);
    frame.append(image);
  }
  if (image.src) {
    frame.style.setProperty('--product-image', `url("${image.src}")`);
  }
  image.tabIndex = 0;
  image.setAttribute('role', 'button');
  image.setAttribute('aria-label', `View full-size image: ${image.alt}`);
  image.title = 'View full-size image';
}

const content = document.getElementById('content');
prepareAddedImages(content);

function prepareAddedImages(node) {
  if (node.nodeType !== Node.ELEMENT_NODE) return;
  if (node.matches('img')) prepareMenuImage(node);
  node.querySelectorAll('img').forEach(prepareMenuImage);
}

new MutationObserver(records => {
  records.forEach(record => record.addedNodes.forEach(prepareAddedImages));
}).observe(content, { childList: true, subtree: true });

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
