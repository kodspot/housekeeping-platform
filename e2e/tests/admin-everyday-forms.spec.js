'use strict';

// The admin's everyday forms, used the way an admin uses them: through the real pages, with
// the result checked in the app's data. Until now these forms were only reached through the
// API in tests; a broken button or field on these pages would not have been noticed.
const { test, expect } = require('@playwright/test');
const { setupHospital, auth, ok } = require('./helpers');

test.use({ extraHTTPHeaders: { 'X-Forwarded-For': '10.99.0.41' } });

// The pages dress <select> boxes up (custom-select.js); choose a value as that widget does.
const choose = (page, id, value) => page.evaluate(([i, v]) => {
  const el = document.getElementById(i);
  el.value = v;
  el.dispatchEvent(new Event('change', { bubbles: true }));
}, [id, value]);

test('an admin adds and edits a worker, a room, a work shift and a ticket on the real pages', async ({ page, request }) => {
  const s = await setupHospital(request);
  const h = { headers: auth(s.admin) };
  const pageErrors = [];
  page.on('pageerror', (e) => { if (e.message) pageErrors.push(e.message); });
  await page.goto(`/${s.org.slug}/hk/admin-login`);
  await page.locator('#email').fill(s.adminEmail);
  await page.locator('#password').fill(s.password);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL(/admin-dashboard/);

  await test.step('Workers: add, edit, see details, deactivate', async () => {
    await page.goto(`/${s.org.slug}/hk/admin-workers`);
    await page.getByRole('button', { name: '+ Add Worker' }).click();
    await page.locator('#wName').fill("Sunita O'Brien");
    await page.locator('#wEmpId').fill('EMP-901');
    await page.locator('#wPhone').fill('9000000901');
    await page.locator('#saveBtn').click();
    const row = page.locator('tr, .worker-card, .card', { hasText: "Sunita O'Brien" }).first();
    await expect(row).toBeVisible();
    let list = await ok(await request.get('/api/workers?search=Sunita', h));
    const worker = (list.workers || list).find((w) => w.name === "Sunita O'Brien");
    expect(worker.employeeId).toBe('EMP-901');

    await row.getByRole('button', { name: 'Edit' }).click();
    await expect(page.locator('#wName')).toHaveValue("Sunita O'Brien");
    await page.locator('#wName').fill("Sunita O'Brien-Rao");
    await page.locator('#saveBtn').click();
    const edited = page.locator('tr, .worker-card, .card', { hasText: "Sunita O'Brien-Rao" }).first();
    await expect(edited).toBeVisible();
    expect((await ok(await request.get(`/api/workers/${worker.id}`, h))).name).toBe("Sunita O'Brien-Rao");

    // Buttons whose handlers carry the name (a quote in it must not break them).
    await edited.getByRole('button', { name: 'Stats' }).click();
    await expect(page.locator('.modal-overlay.show, .modal-overlay.active').first()).toBeVisible();
    await page.goto(`/${s.org.slug}/hk/admin-workers`); // a fresh list, the stats window closed

    await page.locator('tr, .worker-card, .card', { hasText: "Sunita O'Brien-Rao" }).first().getByRole('button', { name: 'Deactivate' }).click();
    await page.locator('#_cfmYes').click();
    await expect.poll(async () => (await ok(await request.get(`/api/workers/${worker.id}`, h))).isActive).toBe(false);
  });

  await test.step('Locations: add a room under Floor 1', async () => {
    await page.goto(`/${s.org.slug}/hk/admin-locations`);
    await page.getByRole('button', { name: '+ Add Location' }).click();
    await page.locator('#locName').fill('Ward 199');
    await choose(page, 'locType', 'ROOM');
    await choose(page, 'locParent', s.floors[0].id);
    await page.locator('#locForm button[type=submit]').click();
    await expect(page.locator('body')).toContainText('Ward 199');
    const locs = await ok(await request.get('/api/locations', h));
    const room = (locs.locations || locs).find((l) => l.name === 'Ward 199');
    expect([room.type, room.parentId]).toEqual(['ROOM', s.floors[0].id]);
  });

  await test.step('Work shifts: add a shift', async () => {
    await page.goto(`/${s.org.slug}/hk/admin-work-shifts`);
    await page.getByRole('button', { name: '+ Add Shift' }).click();
    await page.locator('#sName').fill('Late shift 2-10');
    await page.locator('#sStart').fill('14:00');
    await page.locator('#sEnd').fill('22:00');
    await page.locator('#shiftSaveBtn').click();
    await expect(page.locator('body')).toContainText('Late shift 2-10');
    const shifts = await ok(await request.get('/api/work-shifts', h));
    const shift = (shifts.shifts || shifts).find((x) => x.name === 'Late shift 2-10');
    expect([shift.startHour, shift.endHour]).toEqual([14, 22]);
  });

  await test.step('Tickets: raise one, then change its priority', async () => {
    await page.goto(`/${s.org.slug}/hk/admin-tickets`);
    await page.getByRole('button', { name: '+ New Ticket' }).click();
    await page.locator('#cTitle').fill('Tap leaking in Ward 101');
    await choose(page, 'cLocation', s.rooms[0].id);
    await choose(page, 'cPriority', 'HIGH');
    await page.locator('#createForm button[type=submit]').click();
    const row = page.locator('tr, .ticket-card, .card', { hasText: 'Tap leaking in Ward 101' }).first();
    await expect(row).toBeVisible();
    let tickets = await ok(await request.get('/api/tickets', h));
    const ticket = (tickets.tickets || tickets).find((t) => t.title === 'Tap leaking in Ward 101');
    expect([ticket.priority, ticket.status, ticket.locationId]).toEqual(['HIGH', 'OPEN', s.rooms[0].id]);

    await row.getByRole('button', { name: 'Edit' }).click();
    await expect(page.locator('#eId')).toHaveValue(ticket.id); // the form has loaded the ticket
    await choose(page, 'ePriority', 'URGENT');
    await page.locator('#editForm button[type=submit]').click();
    await expect.poll(async () => (await ok(await request.get(`/api/tickets/${ticket.id}`, h))).priority).toBe('URGENT');
  });

  expect(pageErrors).toEqual([]);
});
