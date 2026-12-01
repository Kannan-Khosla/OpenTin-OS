import '@testing-library/jest-dom/vitest';

// Layout scrolling is verified by the combined browser suite, not jsdom.
Element.prototype.scrollIntoView = function () {};

// jsdom does not implement the browser's native modal dialog focus/inert behavior.
HTMLDialogElement.prototype.showModal = function () {
  this.setAttribute('open', '');
  this.querySelector('[autofocus], button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled)')?.focus();
};
HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };

beforeEach(() => {
  window.location.hash = '';
});
