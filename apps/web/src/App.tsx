import { createBrowserRouter, RouterProvider } from 'react-router-dom';

import { AppShell } from './AppShell.tsx';
import { AdminPage } from './routes/admin.tsx';
import ComparePage from './routes/compare.tsx';
import CompareSelectPage from './routes/compareSelect.tsx';
import { DevHarnessPage } from './routes/devHarness.tsx';
import { DocumentPage } from './routes/document.tsx';
import { HomePage } from './routes/home.tsx';
import { NotFoundPage } from './routes/notFound.tsx';
import { TokenSettingsPage } from './routes/settings-tokens.tsx';
import { SharePage } from './routes/share.tsx';
import { UploadPage } from './routes/upload.tsx';

const router = createBrowserRouter([
  { path: '/share/:shareToken', element: <SharePage /> },
  {
    element: <AppShell />,
    children: [
      { path: '/', element: <HomePage /> },
      { path: '/upload', element: <UploadPage /> },
      { path: '/d/:docId', element: <DocumentPage /> },
      { path: '/d/:docId/v/:versionNumber', element: <DocumentPage /> },
      { path: '/d/:docId/compare', element: <CompareSelectPage /> },
      { path: '/d/:docId/compare/:fromV/:toV', element: <ComparePage /> },
      { path: '/dev/harness', element: <DevHarnessPage /> },
      { path: '/admin', element: <AdminPage /> },
      { path: '/settings/tokens', element: <TokenSettingsPage /> },
      { path: '*', element: <NotFoundPage /> },
    ],
  },
]);

export function App() {
  return <RouterProvider router={router} />;
}
