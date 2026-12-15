const form = document.getElementById('contact-form');
const statusBox = document.getElementById('form-status');
const yearEl = document.getElementById('year');

if (yearEl) {
  yearEl.textContent = new Date().getFullYear();
}

// Mobile navigation toggle
const navToggle = document.querySelector('.nav-toggle');
const mainNav = document.getElementById('main-nav');

if (navToggle && mainNav) {
  navToggle.addEventListener('click', () => {
    const isOpen = mainNav.classList.toggle('open');
    navToggle.setAttribute('aria-expanded', String(isOpen));
    navToggle.setAttribute('aria-label', isOpen ? 'Close navigation menu' : 'Open navigation menu');
  });

  mainNav.addEventListener('click', (event) => {
    if (event.target.closest('a')) {
      mainNav.classList.remove('open');
      navToggle.setAttribute('aria-expanded', 'false');
      navToggle.setAttribute('aria-label', 'Open navigation menu');
    }
  });
}

// Pre-select a service when arriving from a service card (/?service=...#contact)
if (form) {
  const serviceParam = new URLSearchParams(window.location.search).get('service');
  const serviceSelect = form.querySelector('select[name="service"]');

  if (serviceParam && serviceSelect) {
    const matchingOption = Array.from(serviceSelect.options).find(
      (option) => option.value === serviceParam
    );
    if (matchingOption) {
      serviceSelect.value = matchingOption.value;
    }
  }
}

function setStatus(message, type) {
  if (!statusBox) return;
  statusBox.textContent = message;
  statusBox.className = `form-status ${type}`;
}

if (form) {
  form.addEventListener('submit', async (event) => {
    event.preventDefault();

    const formData = new FormData(form);
    const payload = Object.fromEntries(formData.entries());

    const submitButton = form.querySelector('button[type="submit"]');
    const originalButtonText = submitButton ? submitButton.textContent : '';
    if (submitButton) {
      submitButton.disabled = true;
      submitButton.textContent = 'Sending...';
    }

    setStatus('', '');

    try {
      const response = await fetch('/api/contact', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const result = await response.json().catch(() => ({}));

      if (!response.ok) {
        const message = result?.errors
          ? Object.values(result.errors).join(' ')
          : result?.error || 'Please check your form and try again.';
        setStatus(message, 'error');
        return;
      }

      setStatus('Thank you! Your quote request has been submitted successfully.', 'success');
      form.reset();
    } catch (error) {
      console.error('Submission failed:', error);
      setStatus('Something went wrong while submitting your request. Please try again later.', 'error');
    } finally {
      if (submitButton) {
        submitButton.disabled = false;
        submitButton.textContent = originalButtonText;
      }
    }
  });
}
