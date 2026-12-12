import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication, configurationForConnecting session: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: "EffeTune", sessionRole: session.role)
        config.delegateClass = SceneDelegate.self
        return config
    }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        let controller = WebHostController()
        let window = UIWindow(windowScene: scene)
        window.rootViewController = controller
        self.window = window
        window.makeKeyAndVisible()
        controller.services.openFiles(connectionOptions.urlContexts.map(\.url))
    }
    func sceneWillEnterForeground(_ scene: UIScene) {
        guard let controller = window?.rootViewController as? WebHostController,
              controller.isViewLoaded else { return }
        Task { try? await controller.restoreBundleSession() }
    }
    func scene(_ scene: UIScene, openURLContexts contexts: Set<UIOpenURLContext>) {
        guard let controller = window?.rootViewController as? WebHostController else { return }
        controller.services.openFiles(contexts.map(\.url))
    }
}
