/* ========================================
   ILONGOSTAN LODGE — Core UI & Media Experience (AVIF/WebP Optimized)
   ======================================== */

document.addEventListener('DOMContentLoaded', () => {
  initNavbar();
  initScrollReveal();
  initParallax();
  initParticles();
  initMediaExperience();
  initSmoothScroll();
  initCounterAnimation();
  initRoomExplorer();
  initResponsiveUI();
});

function playYoutube(containerId, videoId) {
  const container = document.getElementById(containerId);
  if (!container) return;
  const poster = container.querySelector('.video-overlay');
  const playerArea = container.querySelector('.yt-player-container');
  if (playerArea) {
    playerArea.innerHTML = `
      <iframe src="https://www.youtube.com/embed/${videoId}?autoplay=1&rel=0&modestbranding=1"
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
      lightbox.classList.remove('active');
      document.body.style.overflow = '';
      setTimeout(() => { lightboxImg.src = ''; }, 400);
    }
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
  let activeKey = 'standard';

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
        thumbs: [
          '/media/rooms/standard/20260401_093044-thumb.webp',
          '/media/rooms/standard/20260401_093109-thumb.webp',
          '/media/rooms/standard/20260401_093135-thumb.webp',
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
        title: 'Royal Prince Room',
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
          '/media/rooms/queen/20260401_095940.webp',
          '/media/rooms/queen/20260401_095943.webp',
          '/media/rooms/queen/20260401_100005.webp',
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
  };

  const roomData = roomDataSets[branchSlug] || roomDataSets.dodoma;

  function navigateTo(index) {
    if (!currentImages.length) return;
    currentIndex = ((index % currentImages.length) + currentImages.length) % currentImages.length;
    heroImage.style.opacity = '0';
    setTimeout(() => {
      heroImage.src = currentImages[currentIndex];
      heroImage.onload = () => { heroImage.style.opacity = '1'; };
    }, 180);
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
        <span>${data.images.length} Photos</span> ·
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

      displayArea.style.opacity = '1';
      displayArea.style.transform = 'translateY(0)';
    }, 260);
  }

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

      window.IlongostanBooking.openBookingModal({
        hotelSlug: branchSlug,
        hotelName: liveAvail?.hotel?.name || 'Ilongostan Lodge Dodoma',
        hotelPhone: liveAvail?.hotel?.phone || '0744306626',
        hotelWhatsapp: liveAvail?.hotel?.whatsapp || '255744306626',
        roomTypeSlug: activeKey,
        roomTypeName: data?.title || 'Room',
        roomId: chosenRoom?.id || '',
        roomName: chosenRoom?.name || '',
        checkInDate: ci,
        checkOutDate: co,
        nights: liveAvail?.nights || 1,
        pricePerNightTzs: chosenRoom?.priceTzs || data?.priceTzs || 40000,
      });
    });
  }

  document.addEventListener('keydown', (e) => {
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

  updateDisplay('standard');
}

function switchMap(branch) {
  const mapFrame = document.getElementById('mainContactMap');
  const items = document.querySelectorAll('.contact-item');
  if (!mapFrame) return;

  const maps = {
    dodoma: 'https://www.google.com/maps/embed?pb=!1m18!1m12!1m3!1d3967.5855452285!2d35.74790781!3d-6.160475899999999!2m3!1f0!2f0!3f0!3m2!1i1024!2i768!4f13.1!3m3!1m2!1s0x184de50002b66217%3A0x30a03666a5d842d5!2sIlongostan%20lodge%20dodoma!5e0!3m2!1sen!2stz!4v1712000000000!5m2!1sen!2stz',
    dar: 'https://www.google.com/maps/embed?pb=!1m18!1m12!1m3!1d3961.5!2d39.2244762!3d-6.8724553!2m3!1f0!2f0!3f0!3m2!1i1024!2i768!4f13.1!3m3!1m2!1s0x185c49dba0538c39%3A0x7a36e1cba854b90e!2sIlongostan%20lodge%20Dar%20es%20salaam.!5e0!3m2!1sen!2stz!4v1712000000000!5m2!1sen!2stz',
    mbeya: 'https://www.google.com/maps/embed?pb=!1m18!1m12!1m3!1d15788.97!2d33.43341!3d-8.89448!2m3!1f0!2f0!3f0!3m2!1i1024!2i768!4f13.1!3m3!1m2!1s0x1900a00041cc036f%3A0x798c1fc809b1be52!2sIlongostan%20lodge%20Mbeya!5e0!3m2!1sen!2stz!4v1711990000000!5m2!1sen!2stz',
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

  if (navbar) {
    window.addEventListener('scroll', () => {
      navbar.classList.toggle('scrolled', window.pageYOffset > 50);
    });
  }

  if (navToggle && navLinks) {
    navToggle.addEventListener('click', () => {
      navToggle.classList.toggle('active');
      navLinks.classList.toggle('open');
      document.body.style.overflow = navLinks.classList.contains('open') ? 'hidden' : '';
    });
  }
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

window.addEventListener('load', () => {
  const preloader = document.getElementById('preloader');
  if (preloader) {
    preloader.style.opacity = '0';
    setTimeout(() => preloader.style.display = 'none', 500);
  }
});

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
