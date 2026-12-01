const button = document.querySelector('#pay');
const status = document.querySelector('#status');
button.addEventListener('click', async () => {
  button.disabled = true;
  try {
    const response = await fetch(location.pathname + '/settle', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Minute-Book': '1' }, body: '{}' });
    if (!response.ok) throw Error('The test payment could not be confirmed. Retry this same order.');
    status.textContent = 'Test payment confirmed. Return to OpenTin and complete the sale.';
    button.textContent = 'Simulated payment complete';
  } catch (error) { status.textContent = error.message; button.disabled = false; }
});
