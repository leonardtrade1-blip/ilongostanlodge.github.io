/* ========================================
   ILONGOSTAN LODGE — Core UI, Multi-Branch Room Explorer & Concierge
   ======================================== */

document.addEventListener('DOMContentLoaded', () => {
  initNavbar();
  initBackToTop();
  initScrollReveal();
  initParallax();
  initParticles();
  initMediaExperience();
  initSmoothScroll();
  initCounterAnimation();
  initRoomExplorer();
  initFaqAccordion();
  initWhatsAppConcierge();
  initResponsiveUI();
  dismissPreloader();
});

function dismissPreloader() {
  const preloader = document.getElementById('preloader');
  if (!preloader || preloader.dataset.dismissed) return;
  const hideNow = () => {
    if (preloader.dataset.dismissed) return;
    preloader.dataset.dismissed = '1';
    preloader.style.opacity = '0';
    setTimeout(() => { preloader.style.display = 'none'; }, 380);
  };
  setTimeout(hideNow, 180);
  window.addEventListener('load', hideNow, { once: true });
  setTimeout(hideNow, 1500);
}

function playYoutube(containerId, videoId) {
  const container = document.getElementById(containerId);
  if (!container) return;
  const poster = container.querySelector('.video-overlay');
  const playerArea = container.querySelector('.yt-player-container');
  if (playerArea) {
    const safeId = encodeURIComponent(String(videoId || '').trim());
    playerArea.innerHTML = `
      <iframe title="Ilongostan Lodge Video Tour"
        referrerpolicy="strict-origin-when-cross-origin"
        src="https://www.youtube.com/embed/${safeId}?autoplay=1&rel=0&modestbranding=1"
        allow="autoplay; fullscreen"
        allowfullscreen></iframe>
    `;
    container.classList.add('playing');
    if (poster) poster.classList.add('hidden');
  }
}
window.playYoutube = playYoutube;

function initMediaExperience() {
  const lightbox = document.getElementById('lightbox');
  if (!lightbox) return;
  const lightboxImg = lightbox.querySelector('.lightbox-img');

  function closeLightbox() {
    if (!lightbox.classList.contains('active')) return;
    lightbox.classList.remove('active');
    document.body.style.overflow = '';
    setTimeout(() => { lightboxImg.src = ''; }, 320);
  }

  document.addEventListener('click', (e) => {
    const trigger = e.target.closest('[data-full-view], [data-lightbox]');
    if (!trigger) return;
    e.preventDefault();
    const src = trigger.getAttribute('data-full-view') || trigger.getAttribute('data-lightbox');
    if (src) {
      lightboxImg.src = src;
      lightbox.classList.add('active');
      document.body.style.overflow = 'hidden';
    }
  });

  lightbox.addEventListener('click', (e) => {
    if (e.target === lightbox || e.target.classList.contains('lightbox-close')) {
      closeLightbox();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeLightbox();
  });
}

function initRoomExplorer() {
  const explorerContainer = document.querySelector('.room-explorer');
  if (!explorerContainer) return;

  const tabs = document.querySelectorAll('.explorer-tab');
  const heroImage = document.getElementById('heroImage');
  const heroCounter = document.getElementById('heroCounter');
  const thumbStrip = document.getElementById('explorerThumbs');
  const title = document.getElementById('roomTitle');
  const desc = document.getElementById('roomDesc');
  const categoryBadge = document.getElementById('roomCategory');
  const imageCountEl = document.getElementById('roomImageCount');
  const prevBtn = document.getElementById('heroPrev');
  const nextBtn = document.getElementById('heroNext');
  const fullscreenBtn = document.getElementById('heroFullscreen');
  const bookRoomBtn = document.getElementById('explorerBookBtn');

  let currentImages = [];
  let currentIndex = 0;
  let activeKey = tabs[0]?.dataset?.room || 'standard';

  const branchSlug = explorerContainer.dataset.hotelSlug || 'dodoma';

  const roomDataSets = {
    dodoma: {
      standard: {
        title: 'Standard Room',
        category: 'STANDARD · TZS 40,000 / NIGHT',
        priceTzs: 40000,
        desc: 'Our standard rooms offer elegant design and premium furniture at an affordable price. Experience the ILONGOSTAN standard of comfort with handcrafted dark wood furniture and premium bedding.',
        ytId: 'kIR3uH8tgv4',
        images: [
          '/media/rooms/standard/20260401_093044.webp',
          '/media/rooms/standard/20260401_093109.webp',
          '/media/rooms/standard/20260401_093135.webp',
        ],
        features: [
          { icon: '🛏️', label: 'Premium Bed', detail: 'King-size comfort' },
          { icon: '❄️', label: 'Climate Control', detail: 'Split AC system' },
          { icon: '🚿', label: 'Private Bath', detail: 'Stone-finished' },
          { icon: '✨', label: 'Luxury Finish', detail: 'Dark wood & stone' },
        ],
      },
      executive: {
        title: 'Executive Suite',
        category: 'EXECUTIVE · TZS 50,000 / NIGHT',
        priceTzs: 50000,
        desc: 'Superior furniture and spacious sizing for those who prioritize both business and relaxation. Designed for the modern professional with elegant views and premium finishes throughout.',
        ytId: 'gWdzuTZ27a4',
        images: [
          '/media/rooms/executive/20260401_092037.webp',
          '/media/rooms/executive/20260401_092042.webp',
          '/media/rooms/executive/20260401_092100.webp',
          '/media/rooms/executive/20260401_092116.webp',
          '/media/rooms/executive/20260401_092122.webp',
          '/media/rooms/executive/20260401_092214.webp',
          '/media/rooms/executive/20260401_092235.webp',
          '/media/rooms/executive/20260401_092258.webp',
          '/media/rooms/executive/20260401_092330.webp',
        ],
        features: [
          { icon: '🛏️', label: 'Executive Bed', detail: 'Oversized king' },
          { icon: '💼', label: 'Work Desk', detail: 'Business ready' },
          { icon: '🚿', label: 'Rain Shower', detail: 'Premium fixtures' },
          { icon: '🪟', label: 'Elegant Views', detail: 'Panoramic windows' },
        ],
      },
      king: {
        title: 'Royal King Suite',
        category: 'ROYAL · KING · TZS 70,000 / NIGHT',
        priceTzs: 70000,
        desc: 'Our most grand suite, featuring elegant views and furniture that redefined royalty. Experience the ultimate Ilongostan luxury with spacious design and meticulous craftsmanship.',
        ytId: 'zT-iayLN3OM',
        images: [
          '/media/rooms/king/20260401_093636.webp',
          '/media/rooms/king/20260401_093648.webp',
          '/media/rooms/king/20260401_093651.webp',
          '/media/rooms/king/20260401_093659.webp',
          '/media/rooms/king/20260401_093719.webp',
          '/media/rooms/king/20260401_093728.webp',
          '/media/rooms/king/20260401_093755.webp',
          '/media/rooms/king/20260401_093959.webp',
          '/media/rooms/king/20260401_094004.webp',
          '/media/rooms/king/20260401_094032.webp',
          '/media/rooms/king/20260401_094043.webp',
          '/media/rooms/king/20260401_094049.webp',
          '/media/rooms/king/20260401_094054.webp',
          '/media/rooms/king/20260401_094058.webp',
        ],
        features: [
          { icon: '👑', label: 'Royal Bed', detail: 'Grand king suite' },
          { icon: '🏔️', label: 'Grand Views', detail: 'Panoramic skyline' },
          { icon: '🛁', label: 'Luxury Bath', detail: 'Spa-level design' },
          { icon: '💎', label: 'Premium Suite', detail: 'Crown jewel' },
        ],
      },
      prince: {
        title: 'Royal Prince Suite',
        category: 'ROYAL · PRINCE · TZS 70,000 / NIGHT',
        priceTzs: 70000,
        desc: 'Discover elegant spacing and luxurious views. Every corner is crafted with sophisticated furniture and premium finishes. A room that embodies princely comfort and modern luxury.',
        ytId: '4LDvjx9NQ9k',
        images: [
          '/media/rooms/prince/20260401_091329.webp',
          '/media/rooms/prince/20260401_091348.webp',
          '/media/rooms/prince/20260401_091430.webp',
          '/media/rooms/prince/20260401_091435.webp',
          '/media/rooms/prince/20260401_091450.webp',
          '/media/rooms/prince/20260401_091519.webp',
          '/media/rooms/prince/20260401_091525.webp',
          '/media/rooms/prince/20260401_091602.webp',
          '/media/rooms/prince/20260401_091608.webp',
          '/media/rooms/prince/20260401_091624.webp',
          '/media/rooms/prince/20260401_091900.webp',
        ],
        features: [
          { icon: '🤴', label: 'Prince Suite', detail: 'Generous spacing' },
          { icon: '🛋️', label: 'Lounge Area', detail: 'Designer seating' },
          { icon: '🚿', label: 'Stone Bath', detail: 'Modern finishes' },
          { icon: '🌆', label: 'City Views', detail: 'Dodoma skyline' },
        ],
      },
      queen: {
        title: 'Royal Queen Suite',
        category: 'ROYAL · QUEEN · TZS 60,000 / NIGHT',
        priceTzs: 60000,
        desc: 'Elegant design, fine furniture, private balcony views, and spa-inspired bathroom finishes tailored for memorable Dodoma stays.',
        ytId: 'nyjKFixFnhg',
        images: [
          '/media/rooms/queen/20260401_100005.webp',
          '/media/rooms/queen/20260401_095943.webp',
          '/media/rooms/queen/20260401_095940.webp',
          '/media/rooms/queen/20260401_100012.webp',
          '/media/rooms/queen/20260401_100023.webp',
          '/media/rooms/queen/20260401_100029.webp',
          '/media/rooms/queen/20260401_100044.webp',
          '/media/rooms/queen/20260401_100054.webp',
          '/media/rooms/queen/20260401_100103.webp',
          '/media/rooms/queen/20260401_100108.webp',
          '/media/rooms/queen/20260401_100127.webp',
          '/media/rooms/queen/20260401_100131.webp',
        ],
        features: [
          { icon: '👸', label: 'Queen Suite', detail: 'Luxury balcony' },
          { icon: '🌅', label: 'Balcony View', detail: 'Sunrise vista' },
          { icon: '🛁', label: 'Spa Bath', detail: 'Rainfall shower' },
          { icon: '✨', label: 'Futuristic', detail: 'State-of-the-art' },
        ],
      },
    },
    mbeya: {
      standard: {
        title: 'Highland Standard Room',
        category: 'STANDARD · TZS 25,000 / NIGHT',
        priceTzs: 25000,
        desc: 'Cozy, quiet accommodation ideal for solo travelers and short Southern Highlands stopovers with steaming 24/7 hot showers and guarded parking.',
        ytId: 'blzjlsjTw6Q',
        images: [
          '/media/rooms/standard/20260401_093044.webp',
          '/media/rooms/standard/20260401_093109.webp',
          '/media/rooms/standard/20260401_093135.webp',
        ],
        features: [
          { icon: '🛏️', label: 'Cozy Bed', detail: 'Fresh crisp linens' },
          { icon: '♨️', label: 'Hot Shower', detail: '24/7 warm water' },
          { icon: '🔒', label: 'Secure Compound', detail: '24/7 guarded' },
          { icon: '☕', label: 'Room Service', detail: 'Highland tea & dining' },
        ],
      },
      comfort: {
        title: 'Highland Comfort Room',
        category: 'COMFORT · TZS 30,000 / NIGHT',
        priceTzs: 30000,
        desc: 'Spacious double rooms featuring handcrafted furniture, smart TV, fast Wi-Fi, and tranquil courtyard access at 4C4P+69 Mbeya.',
        ytId: '_TaRgT4yQoU',
        images: [
          '/media/tour/IMG-20260330-WA0013.webp',
          '/media/rooms/executive/20260401_092037.webp',
          '/media/rooms/executive/20260401_092100.webp',
          '/media/tour/IMG-20260330-WA0019.webp',
        ],
        features: [
          { icon: '🛏️', label: 'King Comfort', detail: 'Orthopedic mattress' },
          { icon: '📶', label: 'High-Speed Wi-Fi', detail: 'Work & streaming' },
          { icon: '🚿', label: 'Private En-Suite', detail: 'Modern stone bath' },
          { icon: '🚗', label: 'Free Parking', detail: 'Guarded courtyard' },
        ],
      },
      executive: {
        title: 'Mbeya Executive Suite',
        category: 'EXECUTIVE · TZS 35,000 / NIGHT',
        priceTzs: 35000,
        desc: 'Our flagship Mbeya rooms with expanded floor space, dedicated executive workspace, lounge seating, and quiet highland serenity.',
        ytId: 'JHUKVRfeGuU',
        images: [
          '/media/rooms/prince/20260401_091329.webp',
          '/media/rooms/prince/20260401_091430.webp',
          '/media/rooms/prince/20260401_091519.webp',
          '/media/tour/IMG-20260330-WA0018.webp',
        ],
        features: [
          { icon: '👑', label: 'Premier Space', detail: 'Expanded suite' },
          { icon: '💼', label: 'Executive Desk', detail: 'Business ready' },
          { icon: '🛁', label: 'Luxury Bath', detail: 'Premium fixtures' },
          { icon: '🍽️', label: 'Dining Access', detail: 'In-room service' },
        ],
      },
    },
    dar: {
      standard: {
        title: 'Coastal Standard Room',
        category: 'STANDARD · TZS 35,000 – 40,000 / NIGHT',
        priceTzs: 40000,
        desc: 'Cool, whisper-quiet air-conditioned comfort minutes from Julius Nyerere International Airport — tailored for rapid transit and coastal rests.',
        ytId: 'blzjlsjTw6Q',
        images: [
          '/media/rooms/standard/20260401_093044.webp',
          '/media/rooms/standard/20260401_093109.webp',
          '/media/tour/IMG-20260330-WA0015.webp',
        ],
        features: [
          { icon: '✈️', label: 'Near JNIA Airport', detail: 'Airport Rd corridor' },
          { icon: '❄️', label: 'Full Split AC', detail: 'Coastal cooling' },
          { icon: '🚿', label: 'Private Bath', detail: 'Refreshing rain shower' },
          { icon: '🕐', label: '24/7 Check-In', detail: 'Late flights welcome' },
        ],
      },
      executive: {
        title: 'Dar Executive Room',
        category: 'EXECUTIVE · TZS 45,000 / NIGHT',
        priceTzs: 45000,
        desc: 'Refined business accommodation with dedicated workspace, sound-insulated finishes, crisp AC, and seamless late-night reception check-in.',
        ytId: '_TaRgT4yQoU',
        images: [
          '/media/rooms/executive/20260401_092037.webp',
          '/media/rooms/executive/20260401_092116.webp',
          '/media/rooms/executive/20260401_092235.webp',
          '/media/rooms/executive/20260401_092330.webp',
        ],
        features: [
          { icon: '💼', label: 'Business Ready', detail: 'Dedicated workspace' },
          { icon: '❄️', label: 'Whisper AC', detail: 'Climate control' },
          { icon: '🛏️', label: 'King Bedding', detail: 'Restorative sleep' },
          { icon: '🍽️', label: 'Kitchen & Bar', detail: 'Fresh Swahili cuisine' },
        ],
      },
      deluxe: {
        title: 'Dar Deluxe Suite',
        category: 'DELUXE · TZS 50,000 – 60,000 / NIGHT',
        priceTzs: 55000,
        desc: 'Our finest 1st Floor coastal suites (Ax730 & Ax740) offering generous living area, stone-and-glass luxury bath finishes, and airport proximity.',
        ytId: 'zT-iayLN3OM',
        images: [
          '/media/rooms/king/20260401_093636.webp',
          '/media/rooms/king/20260401_093719.webp',
          '/media/rooms/queen/20260401_100005.webp',
          '/media/rooms/queen/20260401_100023.webp',
        ],
        features: [
          { icon: '💎', label: 'Deluxe Suite', detail: '1st floor privacy' },
          { icon: '🛋️', label: 'Extra Space', detail: 'Lounge & wardrobe' },
          { icon: '🛁', label: 'Spa Bathroom', detail: 'Stone & glass' },
          { icon: '✈️', label: 'Express Transit', detail: 'Airport Rd access' },
        ],
      },
    },
  };

  const roomData = roomDataSets[branchSlug] || roomDataSets.dodoma;

  let navToken = 0;
  function navigateTo(index) {
    if (!currentImages.length) return;
    currentIndex = ((index % currentImages.length) + currentImages.length) % currentImages.length;
    const token = ++navToken;
    const targetSrc = currentImages[currentIndex];
    heroImage.style.opacity = '0';
    setTimeout(() => {
      if (token !== navToken) return;
      const show = () => {
        if (token === navToken) heroImage.style.opacity = '1';
      };
      heroImage.onload = show;
      heroImage.onerror = show;
      heroImage.src = targetSrc;
      if (heroImage.complete && heroImage.naturalWidth > 0) {
        show();
      } else {
        setTimeout(show, 650);
      }
    }, 150);
    heroCounter.textContent = `${currentIndex + 1} / ${currentImages.length}`;
    thumbStrip.querySelectorAll('.thumb-item').forEach((t, i) => t.classList.toggle('active', i === currentIndex));
    const activeThumb = thumbStrip.querySelector('.thumb-item.active');
    if (activeThumb) activeThumb.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
  }

  function updateDisplay(roomKey) {
    const data = roomData[roomKey];
    if (!data) return;
    activeKey = roomKey;

    const displayArea = document.querySelector('.explorer-content');
    displayArea.style.opacity = '0';
    displayArea.style.transform = 'translateY(12px)';

    setTimeout(() => {
      title.textContent = data.title;
      desc.textContent = data.desc;
      categoryBadge.textContent = data.category;

      const featuresEl = document.getElementById('roomFeatures');
      featuresEl.innerHTML = data.features.map(f => `
        <div class="room-feature">
          <span class="feature-icon">${f.icon}</span>
          <div>
            <span class="feature-label">${f.label}</span>
            <span class="feature-detail">${f.detail}</span>
          </div>
        </div>
      `).join('');

      imageCountEl.innerHTML = `
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>
        <span>${data.images.length} Photos</span> &middot;
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="5 3 19 12 5 21 5 3"/></svg>
        <span>1 Video Tour</span>
      `;

      const videoContainer = document.getElementById('explorerVideoContainer');
      if (data.ytId && videoContainer) {
        const posterImg = data.images[0] || '';
        videoContainer.classList.remove('playing');
        videoContainer.innerHTML = `
          <div class="yt-responsive-wrap">
            <div class="video-overlay" onclick="playYoutube('explorerVideoContainer', '${data.ytId}')" style="background-image: url('${posterImg}');">
              <div class="play-icon-custom">▶</div>
            </div>
            <div class="yt-player-container"></div>
          </div>
        `;
      }

      currentImages = data.images;
      currentIndex = 0;

      thumbStrip.innerHTML = '';
      data.images.forEach((imgSrc, idx) => {
        const thumb = document.createElement('div');
        thumb.className = 'thumb-item' + (idx === 0 ? ' active' : '');
        const img = document.createElement('img');
        img.src = imgSrc.replace(/\.webp$/, '-thumb.webp');
        img.onerror = () => { if (img.src !== imgSrc) img.src = imgSrc; };
        img.alt = `${data.title} - Photo ${idx + 1}`;
        thumb.appendChild(img);
        thumb.addEventListener('click', () => navigateTo(idx));
        thumbStrip.appendChild(thumb);
      });

      if (data.images.length > 0) {
        heroImage.src = data.images[0];
        heroImage.style.opacity = '1';
        heroCounter.textContent = `1 / ${data.images.length}`;
      }

      refreshBookButtonLabel();
      displayArea.style.opacity = '1';
      displayArea.style.transform = 'translateY(0)';
    }, 220);
  }

  function refreshBookButtonLabel() {
    if (!bookRoomBtn) return;
    const liveAvail = window.__LATEST_BRANCH_AVAIL;
    const tier = liveAvail?.tiers?.find(t => t.slug === activeKey);
    const data = roomData[activeKey];
    if (tier) {
      bookRoomBtn.textContent = tier.availableCount > 0
        ? `Book ${data?.title || tier.name} (${tier.availableCount} Open) →`
        : `${data?.title || tier.name} — Fully Booked for Dates`;
      bookRoomBtn.disabled = tier.availableCount <= 0;
      bookRoomBtn.style.opacity = tier.availableCount <= 0 ? '0.5' : '';
    } else {
      bookRoomBtn.textContent = 'Book This Room Instantly →';
      bookRoomBtn.disabled = false;
      bookRoomBtn.style.opacity = '';
    }
  }

  window.addEventListener('ilongostan:branch-availability-loaded', refreshBookButtonLabel);

  if (prevBtn) prevBtn.addEventListener('click', () => navigateTo(currentIndex - 1));
  if (nextBtn) nextBtn.addEventListener('click', () => navigateTo(currentIndex + 1));

  if (fullscreenBtn) {
    fullscreenBtn.addEventListener('click', () => {
      const lightbox = document.getElementById('lightbox');
      const lightboxImg = lightbox?.querySelector('.lightbox-img');
      if (lightbox && lightboxImg && currentImages[currentIndex]) {
        lightboxImg.src = currentImages[currentIndex];
        lightbox.classList.add('active');
        document.body.style.overflow = 'hidden';
      }
    });
  }

  if (bookRoomBtn) {
    bookRoomBtn.addEventListener('click', e => {
      e.preventDefault();
      const liveAvail = window.__LATEST_BRANCH_AVAIL;
      const tier = liveAvail?.tiers?.find(t => t.slug === activeKey);
      const chosenRoom = tier?.availableRooms?.[0];
      const data = roomData[activeKey];
      const ci = document.getElementById('availCheckIn')?.value || window.IlongostanBooking.todayIso();
      const co = document.getElementById('availCheckOut')?.value || window.IlongostanBooking.addDaysIso(ci, 1);
      const msDiff = Date.parse(`${co}T12:00:00Z`) - Date.parse(`${ci}T12:00:00Z`);
      const nights = Number.isFinite(msDiff) && msDiff > 0 ? Math.max(1, Math.round(msDiff / 86400000)) : 1;

      window.IlongostanBooking.openBookingModal({
        hotelSlug: branchSlug,
        hotelName: liveAvail?.hotel?.name || `Ilongostan Lodge ${branchSlug}`,
        hotelAddress: liveAvail?.hotel?.address || '',
        hotelPhone: liveAvail?.hotel?.phone || '0744306626',
        hotelWhatsapp: liveAvail?.hotel?.whatsapp || '255744306626',
        roomTypeSlug: activeKey,
        roomTypeName: data?.title || 'Room',
        roomId: chosenRoom?.id || '',
        roomName: chosenRoom?.name || '',
        checkInDate: ci,
        checkOutDate: co,
        nights,
        pricePerNightTzs: chosenRoom?.priceTzs || data?.priceTzs || 40000,
      });
    });
  }

  document.addEventListener('keydown', (e) => {
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (document.getElementById('iloBookingModalBackdrop')?.classList.contains('open')) return;
    if (document.getElementById('lightbox')?.classList.contains('active')) return;
    const rect = explorerContainer.getBoundingClientRect();
    if (rect.top < window.innerHeight && rect.bottom > 0) {
      if (e.key === 'ArrowLeft') navigateTo(currentIndex - 1);
      if (e.key === 'ArrowRight') navigateTo(currentIndex + 1);
    }
  });

  tabs.forEach(tab => {
    tab.addEventListener('click', () => {
      tabs.forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      updateDisplay(tab.dataset.room);
    });
  });

  updateDisplay(activeKey);
}

function initFaqAccordion() {
  document.querySelectorAll('.faq-q').forEach(btn => {
    btn.addEventListener('click', () => {
      const item = btn.closest('.faq-item');
      if (!item) return;
      const isOpen = item.classList.toggle('open');
      btn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    });
  });
}

function initWhatsAppConcierge() {
  if (document.querySelector('.wa-concierge-fab')) return;
  const branchSlug = document.getElementById('liveBranchAvailability')?.dataset?.hotelSlug || '';
  const map = {
    dodoma: { phone: '255744306626', label: 'Dodoma Reception' },
    mbeya: { phone: '255767306626', label: 'Mbeya Reception' },
    dar: { phone: '255759306656', label: 'Dar es Salaam Reception' },
  };
  const cfg = map[branchSlug] || { phone: '255744306626', label: '24/7 Concierge' };
  const text = encodeURIComponent(`Hello ${cfg.label} at Ilongostan Lodge, I would like assistance with my reservation.`);
  const a = document.createElement('a');
  a.className = 'wa-concierge-fab';
  a.href = `https://wa.me/${cfg.phone}?text=${text}`;
  a.target = '_blank';
  a.rel = 'noopener';
  a.setAttribute('aria-label', 'Chat with 24/7 WhatsApp Reception');
  a.innerHTML = `<span>💬</span><span>WhatsApp ${cfg.label}</span>`;
  document.body.appendChild(a);
}

function switchMap(branch) {
  const mapFrame = document.getElementById('mainContactMap');
  const items = document.querySelectorAll('.contact-item');
  if (!mapFrame) return;

  const maps = {
    dodoma: 'https://maps.google.com/maps?q=-6.1604759,35.7479078+(Ilongostan+Lodge+Dodoma)&t=&z=16&ie=UTF8&iwloc=B&output=embed',
    dar: 'https://maps.google.com/maps?q=-6.8724553,39.2244762+(Ilongostan+Lodge+Dar+es+Salaam)&t=&z=16&ie=UTF8&iwloc=B&output=embed',
    mbeya: 'https://maps.google.com/maps?q=-8.89448,33.43341+(Ilongostan+Lodge+Mbeya)&t=&z=16&ie=UTF8&iwloc=B&output=embed',
  };

  mapFrame.style.opacity = '0.4';
  setTimeout(() => {
    mapFrame.src = maps[branch] || maps.dodoma;
    mapFrame.style.opacity = '1';
  }, 260);

  items.forEach(item => {
    item.classList.remove('active');
    if (item.dataset.location === branch) item.classList.add('active');
  });
}
window.switchMap = switchMap;

function initResponsiveUI() {
  const detectUI = () => {
    if (window.innerWidth > window.innerHeight) {
      document.body.classList.add('landscape');
      document.body.classList.remove('portrait');
    } else {
      document.body.classList.add('portrait');
      document.body.classList.remove('landscape');
    }
  };
  window.addEventListener('resize', detectUI);
  detectUI();
}

function initNavbar() {
  const navbar = document.querySelector('.navbar');
  const navToggle = document.querySelector('.nav-toggle');
  const navLinks = document.querySelector('.nav-links');
  const navOverlay = document.querySelector('.nav-overlay');

  if (navbar) {
    window.addEventListener('scroll', () => {
      navbar.classList.toggle('scrolled', window.pageYOffset > 50);
    }, { passive: true });
  }

  function closeMobileMenu() {
    navToggle?.classList.remove('active');
    navLinks?.classList.remove('open');
    navOverlay?.classList.remove('active');
    navToggle?.setAttribute('aria-expanded', 'false');
    document.body.style.overflow = '';
  }

  if (navToggle && navLinks) {
    navToggle.setAttribute('aria-expanded', 'false');
    navToggle.addEventListener('click', () => {
      const opening = !navLinks.classList.contains('open');
      navToggle.classList.toggle('active', opening);
      navLinks.classList.toggle('open', opening);
      navOverlay?.classList.toggle('active', opening);
      navToggle.setAttribute('aria-expanded', opening ? 'true' : 'false');
      document.body.style.overflow = opening ? 'hidden' : '';
    });

    navOverlay?.addEventListener('click', closeMobileMenu);
    navLinks.querySelectorAll('a').forEach(link => {
      link.addEventListener('click', closeMobileMenu);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && navLinks.classList.contains('open')) closeMobileMenu();
    });
  }
}

function initBackToTop() {
  const btn = document.getElementById('backToTop');
  if (!btn) return;
  const syncVisibility = () => {
    btn.classList.toggle('visible', window.scrollY > 400);
  };
  window.addEventListener('scroll', syncVisibility, { passive: true });
  syncVisibility();
  btn.addEventListener('click', () => {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });
}

function initScrollReveal() {
  const revealElements = document.querySelectorAll('.reveal, .reveal-left, .reveal-right');
  if (!('IntersectionObserver' in window)) {
    revealElements.forEach(el => el.classList.add('revealed'));
    return;
  }
  const observer = new IntersectionObserver((entries) => {
    entries.forEach(entry => {
      if (entry.isIntersecting) {
        entry.target.classList.add('revealed');
        observer.unobserve(entry.target);
      }
    });
  }, { threshold: 0.08 });
  revealElements.forEach(el => observer.observe(el));
}

function initParallax() {
  const parallaxElements = document.querySelectorAll('[data-parallax]');
  if (!parallaxElements.length) return;
  window.addEventListener('scroll', () => {
    const scrolled = window.pageYOffset;
    parallaxElements.forEach(el => {
      const speed = parseFloat(el.dataset.parallax) || 0.3;
      el.style.transform = `translateY(${scrolled * speed}px)`;
    });
  });
}

function initParticles() {
  const container = document.querySelector('.hero-particles');
  if (!container) return;
  const fragment = document.createDocumentFragment();
  for (let i = 0; i < 15; i++) {
    const p = document.createElement('div');
    p.className = 'particle';
    p.style.left = Math.random() * 100 + '%';
    p.style.animationDelay = Math.random() * 5 + 's';
    fragment.appendChild(p);
  }
  container.appendChild(fragment);
}

// Preloader dismissal is handled non-blockingly by dismissPreloader().

function initSmoothScroll() {
  document.querySelectorAll('a[href^="#"]').forEach(anchor => {
    anchor.addEventListener('click', function (e) {
      const href = this.getAttribute('href');
      if (href && href.startsWith('#') && href.length > 1) {
        e.preventDefault();
        const target = document.querySelector(href);
        if (target) {
          window.scrollTo({ top: target.offsetTop - 80, behavior: 'smooth' });
        }
      }
    });
  });
}

function initCounterAnimation() {
  const counters = document.querySelectorAll('[data-count]');
  if (!counters.length) return;
  if (!('IntersectionObserver' in window)) {
    counters.forEach(el => { el.textContent = el.dataset.count + (el.dataset.suffix || ''); });
    return;
  }
  const observer = new IntersectionObserver((entries) => {
    entries.forEach(entry => {
      if (entry.isIntersecting) {
        const el = entry.target;
        const target = parseInt(el.dataset.count, 10);
        let current = 0;
        const step = Math.max(1, target / 35);
        const timer = setInterval(() => {
          current += step;
          if (current >= target) {
            el.textContent = target + (el.dataset.suffix || '');
            clearInterval(timer);
          } else {
            el.textContent = Math.floor(current) + (el.dataset.suffix || '');
          }
        }, 30);
        observer.unobserve(el);
      }
    });
  }, { threshold: 0.4 });
  counters.forEach(c => observer.observe(c));
}
