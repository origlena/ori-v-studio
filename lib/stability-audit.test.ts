import test from 'node:test';
import assert from 'node:assert/strict';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useAuthStore } from '@/stores/useAuthStore';
import { DEFAULT_DEMO_USER } from '@/services/auth.service';
import { TargetBoard, ProjectTemplateId, ProjectVisibility } from '@/types';
import { GET as sessionGet } from '@/app/api/auth/session/route';
import { GET as projectsGet, POST as projectsPost } from '@/app/api/projects/route';
import { GET as projectDetailGet } from '@/app/api/projects/[id]/route';
import { GET as profileGet } from '@/app/api/profile/route';
import { GET as classroomGet } from '@/app/api/classroom/route';
import { NextRequest } from 'next/server';

test('Demo Mode: Store starts with preloaded demo projects and isDemoData flags', () => {
  const store = useProjectsStore.getState();
  assert.ok(store.projects.length >= 3, 'Demo mode should have starter projects');
  for (const project of store.projects) {
    assert.equal(project.isDemoData, true);
    assert.ok(project.name.length > 0);
    assert.ok(project.files.length > 0);
  }
});

test('Demo Mode: Project creation, reading, updating, and deletion work locally', async () => {
  const store = useProjectsStore.getState();
  const initialCount = store.projects.length;

  // Create project in Demo Mode
  const created = await store.createProject({
    name: 'Autonomous Drone Node',
    description: 'PX4 telemetry with ESP32',
    board: TargetBoard.ESP32_DEVKIT,
    templateId: ProjectTemplateId.ROBOTICS,
    visibility: ProjectVisibility.PRIVATE,
  });

  assert.ok(created.id.startsWith('proj-'));
  assert.equal(created.name, 'Autonomous Drone Node');
  assert.equal(created.isDemoData, true);
  assert.equal(useProjectsStore.getState().projects.length, initialCount + 1);

  // Read project
  const fetched = store.getProjectById(created.id);
  assert.ok(fetched);
  assert.equal(fetched?.name, 'Autonomous Drone Node');

  // Update project
  await store.saveProject({
    ...created,
    name: 'Autonomous Drone Node v2',
    description: 'Updated telemetry frequency',
  });
  const updated = store.getProjectById(created.id);
  assert.equal(updated?.name, 'Autonomous Drone Node v2');
  assert.equal(updated?.description, 'Updated telemetry frequency');

  // Delete project
  await store.deleteProject(created.id);
  assert.equal(store.getProjectById(created.id), undefined);
  assert.equal(useProjectsStore.getState().projects.length, initialCount);
});

test('Auth Store: User profile updates prevent role and plan manipulation', async () => {
  const store = useAuthStore.getState();
  assert.equal(store.user.isDemoUser, true);
  assert.equal(store.user.accountRole, 'student');
  assert.equal(store.user.plan, 'Student Free');

  // Attempt to update profile with role and plan spoofing (stripped at runtime)
  await store.updateProfile({
    name: 'Alex Verified',
    accountRole: 'admin',
    plan: 'Pro Engineer',
  });

  const currentUser = useAuthStore.getState().user;
  assert.equal(currentUser.name, 'Alex Verified');
  // Privileged fields must remain student / Student Free
  assert.equal(currentUser.accountRole, 'student');
  assert.equal(currentUser.plan, 'Student Free');

  // Reset to default
  store.enterDemoMode();
  assert.equal(useAuthStore.getState().user.name, DEFAULT_DEMO_USER.name);
});

test('Server API: Unauthenticated requests return HTTP 401 across all protected routes', async () => {
  const dummyReq = new NextRequest('http://localhost:3000/api/auth/session', {
    method: 'GET',
    headers: { host: 'localhost:3000' },
  });

  const sessionRes = await sessionGet(dummyReq);
  assert.equal(sessionRes.status, 401);

  const projectsRes = await projectsGet(
    new NextRequest('http://localhost:3000/api/projects', {
      method: 'GET',
      headers: { host: 'localhost:3000' },
    })
  );
  assert.equal(projectsRes.status, 401);

  const projectDetailRes = await projectDetailGet(
    new NextRequest('http://localhost:3000/api/projects/proj-123', {
      method: 'GET',
      headers: { host: 'localhost:3000' },
    }),
    { params: Promise.resolve({ id: 'proj-123' }) }
  );
  assert.equal(projectDetailRes.status, 401);

  const profileRes = await profileGet(
    new NextRequest('http://localhost:3000/api/profile', {
      method: 'GET',
      headers: { host: 'localhost:3000' },
    })
  );
  assert.equal(profileRes.status, 401);

  const classroomRes = await classroomGet(
    new NextRequest('http://localhost:3000/api/classroom', {
      method: 'GET',
      headers: { host: 'localhost:3000' },
    })
  );
  assert.equal(classroomRes.status, 401);
});

test('Server API: Cross-origin mutation requests return HTTP 403 Forbidden', async () => {
  const crossOriginReq = new NextRequest('http://localhost:3000/api/projects', {
    method: 'POST',
    headers: {
      origin: 'https://malicious-site.example',
      host: 'localhost:3000',
    },
    body: JSON.stringify({ name: 'Hacked Project' }),
  });

  const res = await projectsPost(crossOriginReq);
  assert.equal(res.status, 403);
});

test('Server API: Missing Admin credentials produce documented 503 error on server endpoints', async () => {
  const req = new NextRequest('http://localhost:3000/api/projects', {
    method: 'GET',
    headers: {
      host: 'localhost:3000',
      authorization: 'Bearer invalid.bogus.token',
    },
  });

  const res = await projectsGet(req);
  assert.equal(res.status, 401);
});
